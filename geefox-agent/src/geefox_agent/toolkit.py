"""Actuator-Powered Recon, Live Selector Testing, and Workflow Dry-Run Toolkit.

Every page exploration and selector verification operation executes inside
`dscrawler-actuator`'s real Playwright Chromium browser session (live JS rendering,
computed styles, NetworkTap XHR capture, and DOMDistiller) — never static curl!
"""

from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import suppress
from copy import deepcopy
from typing import Any
import httpx

from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.compiler import compile_workflow
from geefox_actuator.engine.debug import sample_value
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.models.ir import GFlowWorkflow
from geefox_agent.local_auth import actuator_auth_headers
from geefox_actuator.server.sessions import workflow_session_id
from geefox_agent.graph_builder import BatchUpsertError, CanvasGraphBuilder, ConnectionScopeError
from geefox_agent.quality import OutputReview, has_sample, output_samples, preview_rows, review_output
from geefox_agent.recipes import RECIPES, get_recipe, suggest_recipes_for_recon


_NODE_POLICY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "description": "Optional runtime reliability policy (timeouts, retries, error fallback, random jitter delay)",
    "properties": {
        "timeoutMs": {"type": "integer", "minimum": 100},
        "retryCount": {"type": "integer", "minimum": 0},
        "retryBackoffMs": {"type": "integer", "minimum": 0},
        "onError": {"type": "string", "enum": ["fail", "continue_with_null", "fallback_value"]},
        "fallbackValue": {},
        "jitterDelayMs": {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 2},
    },
}


OPENAI_TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "actuator_recon_page",
            "description": (
                "Launch/reuse dscrawler-actuator's real Playwright Chromium browser to render the target URL, "
                "wait for JS hydration, capture XHR/Fetch JSON APIs, and distill the live rendered DOM structure "
                "(repeating list/card selectors, candidate child fields with samples, pagination controls, detail landmarks, overlays)."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "Target URL to navigate and analyze (omit to re-distill current live page)"},
                    "waitUntil": {
                        "type": "string",
                        "enum": ["domcontentloaded", "load", "networkidle"],
                        "default": "domcontentloaded",
                    },
                    "settleMs": {"type": "integer", "default": 1200, "description": "Extra hydration wait in ms"},
                    "proxyMode": {
                        "type": "string",
                        "enum": ["inherit", "profile", "direct"],
                        "description": "Optional explicit proxy override for this recon call (default stays direct).",
                    },
                    "proxyId": {"type": "string", "description": "Optional proxy profile id when proxyMode == 'profile'."},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_interact_and_recon",
            "description": (
                "Perform an exploratory browser interaction in geefox-actuator (click/fill/press/hover/scroll/goto/goBack/removeOverlay/waitFor) "
                "using CSS, text, role, or XPath locators, and return BOTH the interaction outcome (errors, URL change, new tab) and the updated live DOM structure."
            ),
            "parameters": {
                "type": "object",
                "required": ["actionType"],
                "properties": {
                    "actionType": {
                        "type": "string",
                        "enum": ["click", "fill", "press", "hover", "scrollBottom", "goto", "goBack", "removeOverlay", "waitFor"],
                    },
                    "strategy": {
                        "type": "string",
                        "enum": ["css", "xpath", "role", "text", "label", "placeholder", "testId"],
                        "default": "css",
                    },
                    "selector": {"type": "string", "description": "Target locator string for click/fill/press/hover/removeOverlay/waitFor"},
                    "roleName": {"type": "string", "description": "Accessible role name when strategy == 'role'"},
                    "hasText": {"type": "string", "description": "Optional text filter inside matched element"},
                    "text": {"type": "string", "description": "Text to fill when actionType == 'fill', or key name when actionType == 'press' (e.g. 'Enter')"},
                    "pressEnter": {"type": "boolean", "default": False, "description": "Press Enter right after fill"},
                    "url": {"type": "string", "description": "URL when actionType == 'goto'"},
                    "waitMs": {"type": "integer", "default": 900, "description": "Wait duration in ms after interaction or timeout for waitFor"},
                    "frameChain": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_inspect_dom",
            "description": (
                "Inspect the pruned live HTML DOM subtree under a CSS selector (including href, src, data-src, data-* attributes, "
                "open Shadow DOM, and iframes via frameChain) so you can see exact child structure instead of guessing selectors."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "default": "body", "description": "CSS selector of the container/element to inspect"},
                    "maxDepth": {"type": "integer", "minimum": 1, "maximum": 8, "default": 4},
                    "maxChildren": {"type": "integer", "minimum": 1, "maximum": 30, "default": 12},
                    "includeAttributes": {"type": "boolean", "default": True},
                    "frameChain": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_inspect_api",
            "description": (
                "Inspect captured XHR/Fetch JSON responses from the live browser session, returning queryParams, postDataPreview, "
                "inferred JSON schema, detectedListPaths (e.g. data.items), and a bounded response sample."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "urlPattern": {"type": "string", "description": "Substring or glob pattern to filter captured API URLs (omit for recent APIs)"},
                    "includeSample": {"type": "boolean", "default": True},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 10, "default": 5},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_view_screenshot",
            "description": (
                "Capture/attach the current browser viewport screenshot for visual inspection (use when recon shows suspicious layout, "
                "login wall, CAPTCHA/bot challenge, blocking modal, skeleton screen, or 0 selector matches)."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "reason": {"type": "string", "description": "Why visual inspection is needed"},
                    "quality": {"type": "integer", "minimum": 20, "maximum": 95, "default": 65},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_test_locator",
            "description": (
                "Test a candidate SmartLocator on the live rendered page inside geefox-actuator, visually highlight "
                "matched elements, and return exact matchedCount plus sample texts/hrefs before generating nodes."
            ),
            "parameters": {
                "type": "object",
                "required": ["selector"],
                "properties": {
                    "strategy": {
                        "type": "string",
                        "enum": ["css", "xpath", "role", "text", "label", "placeholder", "testId"],
                        "default": "css",
                    },
                    "selector": {"type": "string"},
                    "roleName": {"type": "string"},
                    "hasText": {"type": "string"},
                    "frameChain": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_set_workflow_meta",
            "description": "Set a clear human-readable title and description for the workflow on geefox-orchestrator.",
            "parameters": {
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": {"type": "string"},
                    "description": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_search_custom_nodes",
            "description": "Find installed composite nodes by label, purpose or keyword. Use an empty query to browse available custom nodes.",
            "parameters": {"type": "object", "properties": {"query": {"type": "string"}}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_describe_node",
            "description": "Read exact node configuration, default values, conditional inputs, and output contract for one (`type`) or multiple (`types`) node types before configuring unfamiliar nodes.",
            "parameters": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "description": "Single node type"},
                    "types": {"type": "array", "items": {"type": "string"}, "description": "Batch list of node types to inspect together"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_get_recipe",
            "description": "Fetch a standard, validated GFlow workflow blueprint (nodes + wiring + pitfalls) for a common crawling pattern.",
            "parameters": {
                "type": "object",
                "required": ["pattern"],
                "properties": {
                    "pattern": {
                        "type": "string",
                        "enum": list(RECIPES.keys()),
                        "description": "Blueprint pattern name",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_get_workflow",
            "description": "Read the exact current live workflow topology (nodes, parentIds, edges, configKeys, and any scopeIssues).",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_upsert_nodes",
            "description": (
                "Atomically build or update a multi-node workflow (or subgraph) in topological order in a single call while still streaming progressive canvas patches to the UI. "
                "Rolls back cleanly on any availability or scope error."
            ),
            "parameters": {
                "type": "object",
                "required": ["nodes"],
                "properties": {
                    "nodes": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 20,
                        "items": {
                            "type": "object",
                            "required": ["id", "type", "label", "config"],
                            "properties": {
                                "id": {"type": "string"},
                                "slug": {"type": "string"},
                                "type": {"type": "string"},
                                "label": {"type": "string"},
                                "parentId": {"type": "string"},
                                "connectFromId": {"type": "string"},
                                "connectFromHandle": {"type": "string", "default": "out"},
                                "config": {"type": "object"},
                                "policy": _NODE_POLICY_SCHEMA,
                                "reason": {"type": "string"},
                            },
                        },
                    },
                    "reason": {"type": "string", "description": "Brief summary of this workflow batch"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_upsert_node",
            "description": (
                "Add a single GFlow node (or update an existing node by id) onto the geefox-orchestrator visual canvas "
                "and optionally wire it from an upstream node. Call this step-by-step so the user sees each node appear progressively!"
            ),
            "parameters": {
                "type": "object",
                "required": ["id", "type", "label", "config"],
                "properties": {
                    "id": {"type": "string", "description": "Clean semantic identifier, e.g. 'open_list', 'page_loop', 'extract_cards'"},
                    "slug": {"type": "string", "description": "Variable slug (defaults to id)"},
                    "type": {"type": "string", "description": "Must be a valid node type from protocol/node-specs.json"},
                    "label": {"type": "string", "description": "Concise Chinese label shown on the node card"},
                    "parentId": {"type": "string", "description": "Immediate container ID for nested nodes, or '' for the workflow root. An omitted parent preserves an existing node's location. For a new ordinary node it defaults to the upstream node's scope; output.emit defaults to the workflow root."},
                    "connectFromId": {"type": "string", "description": "Previous node ID with the same parentId. Omit for a container's first child, which starts automatically. For a step after a container, name the container itself, not its last child."},
                    "connectFromHandle": {
                        "type": "string",
                        "default": "out",
                        "description": "Source handle ('out', 'if_true', 'else', 'catch')",
                    },
                    "config": {"type": "object", "description": "Node configuration matching node-specs.json"},
                    "policy": _NODE_POLICY_SCHEMA,
                    "reason": {"type": "string", "description": "Short user-facing reason for this node or edit. For repairs, cite the observed input, output, or failure."},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "canvas_remove_node",
            "description": "Remove an obsolete or incorrect node from the canvas.",
            "parameters": {
                "type": "object",
                "required": ["nodeId"],
                "properties": {"nodeId": {"type": "string"}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_dry_run_workflow",
            "description": (
                "Execute the current canvas workflow on dscrawler-actuator's real Playwright engine (capped to maxIterationsCap "
                "for fast verification) to verify every node runs cleanly and extracts non-empty structured data!"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "maxIterationsCap": {"type": "integer", "minimum": 1, "maximum": 10, "default": 2},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_get_active_run",
            "description": (
                "Lock-free check of whether the current browser session still has an active workflow run or dry-run "
                "holding the browser lock (for example, after generation was previously stopped mid-run)."
            ),
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_stop_active_run",
            "description": (
                "Actively cancel the currently running workflow or dry-run occupying this browser session and wait for the "
                "browser lock to release so you can continue recon, editing, or start a fresh dry-run."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "requestId": {"type": "string", "description": "Optional requestId of the active run to stop"},
                    "reason": {"type": "string", "description": "Brief reason for stopping the active run"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_inspect_step",
            "description": "Read a step from the last real dry-run: inputs, loop item, output sample, original lengths for shortened text previews, errors and replay checkpoint availability.",
            "parameters": {
                "type": "object", "required": ["nodeId"],
                "properties": {
                    "nodeId": {"type": "string", "description": "Node ID or slug"},
                    "iteration": {"type": "integer", "minimum": 0, "description": "Zero-based loop iteration"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_replay_step",
            "description": "Retry only the failed node with its recorded loop context and previous inputs. For a failure opening page.tab_scope, only open the tab and report its URL/title. If upstream inputs changed, rerun the workflow.",
            "parameters": {
                "type": "object", "required": ["nodeId"],
                "properties": {
                    "nodeId": {"type": "string", "description": "Failed node ID or slug"},
                    "iteration": {"type": "integer", "minimum": 0, "description": "Zero-based loop iteration"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_review_output",
            "description": "Review the latest dry-run samples against the user's request. Decide accept or repair, explain evidence, and provide checks validated against the full records, including original text lengths.",
            "parameters": {
                "type": "object", "required": ["runId", "decision", "reason"],
                "properties": {
                    "runId": {"type": "string"},
                    "decision": {"type": "string", "enum": ["accept", "repair"]},
                    "reason": {"type": "string", "description": "What the actual samples show and whether they match the requested output"},
                    "checks": {"type": "array", "items": {
                        "type": "object", "required": ["source", "name", "minRecords"],
                        "properties": {
                            "source": {"type": "string", "enum": ["dataset", "node"]},
                            "name": {"type": "string", "description": "Dataset name or extraction node slug from outputSamples"},
                            "minRecords": {"type": "integer", "minimum": 1},
                            "requiredFields": {"type": "array", "items": {"type": "string"}},
                            "uniqueBy": {"type": "string"},
                            "urlFields": {"type": "array", "items": {"type": "string"}},
                            "minTextLengths": {"type": "object", "additionalProperties": {"type": "integer"}},
                        },
                    }},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "agent_request_node_setup",
            "description": (
                "Notify the user when the workflow MUST use one or more [UNAVAILABLE] nodes that require configuration "
                "(e.g., Redis cache, OCR HTTP endpoint, LLM API key, notifications, SQL database, file root, shell whitelist) "
                "or need to be enabled in the Node Manager. Never add [UNAVAILABLE] nodes to the canvas; call this tool instead."
            ),
            "parameters": {
                "type": "object",
                "required": ["summary", "nodes"],
                "properties": {
                    "summary": {"type": "string", "description": "Short explanation of why these nodes are needed and what must be configured."},
                    "nodes": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "required": ["nodeType", "reason"],
                            "properties": {
                                "nodeType": {"type": "string", "description": "Exact node type such as 'io.cache' or 'doc.ocr'"},
                                "packageId": {"type": "string", "description": "Optional packageId from node catalog"},
                                "requiredAction": {
                                    "type": "string",
                                    "enum": ["configure_and_enable", "enable", "fix_config"],
                                    "default": "configure_and_enable",
                                },
                                "reason": {"type": "string", "description": "Why this node is required for the user's goal"},
                            },
                        },
                    },
                    "canProceedWithout": {"type": "boolean", "default": False},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "agent_ask_user",
            "description": (
                "Ask the user to choose between multiple valid technical or workflow design options BEFORE building nodes "
                "(e.g., Redis vs local SQLite cache, cache TTL expiry duration, which configured profile to use, deduplication write timing, "
                "notification channel, or target extraction scope). Renders an interactive choice card in chat."
            ),
            "parameters": {
                "type": "object",
                "required": ["title", "questions"],
                "properties": {
                    "title": {"type": "string", "description": "Card title summarizing the decision"},
                    "description": {"type": "string", "description": "Optional brief context explaining the tradeoff"},
                    "questions": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "required": ["id", "question", "options"],
                            "properties": {
                                "id": {"type": "string"},
                                "question": {"type": "string"},
                                "multiSelect": {"type": "boolean", "default": False},
                                "allowCustom": {"type": "boolean", "default": True},
                                "options": {
                                    "type": "array",
                                    "minItems": 2,
                                    "items": {
                                        "type": "object",
                                        "required": ["value", "label"],
                                        "properties": {
                                            "value": {"type": "string"},
                                            "label": {"type": "string"},
                                            "description": {"type": "string"},
                                            "recommended": {"type": "boolean", "default": False},
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    },
]

DEFAULT_SCHEDULE_PRESETS: list[dict[str, Any]] = [
    {
        "label": "每天 09:00",
        "mode": "cron",
        "config": {"expression": "0 9 * * *", "jitterSec": 15},
        "overlapPolicy": "skip",
    },
    {
        "label": "工作日 09:00–18:00 每 30 分钟",
        "mode": "window_interval",
        "config": {
            "every": 30,
            "unit": "minutes",
            "weekdays": [1, 2, 3, 4, 5],
            "timeWindows": [{"start": "09:00", "end": "18:00"}],
            "jitterSec": 15,
        },
        "overlapPolicy": "skip",
    },
    {
        "label": "每 1 小时一次",
        "mode": "interval",
        "config": {"every": 1, "unit": "hours", "jitterSec": 15},
        "overlapPolicy": "skip",
    },
]

SCHEDULE_TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "agent_create_schedule",
            "description": (
                "Create and immediately enable a scheduled task dispatch rule in DsCrawler Desktop for the current workflow. "
                "Use this AFTER dry-run and output review pass when the user ALREADY explicitly specified a schedule time, "
                "interval, time window, or Cron cadence in conversation."
            ),
            "parameters": {
                "type": "object",
                "required": ["mode", "config"],
                "properties": {
                    "name": {"type": "string", "description": "Optional descriptive schedule name"},
                    "mode": {
                        "type": "string",
                        "enum": ["once", "interval", "window_interval", "cron"],
                        "description": "Schedule mode: once, interval, window_interval, or cron",
                    },
                    "config": {
                        "type": "object",
                        "description": (
                            "Mode-specific config. "
                            "once: {runAt: ISO or 'YYYY-MM-DD HH:MM'}. "
                            "interval: {every: int>=1, unit: 'minutes'|'hours'|'days', startAt?, endAt?, jitterSec?}. "
                            "window_interval: {timeWindows: [{start:'HH:MM', end:'HH:MM'}], every: int>=1, unit: 'minutes'|'hours', weekdays?: [1..7], startDate?: 'YYYY-MM-DD', endDate?: 'YYYY-MM-DD', jitterSec?}. "
                            "cron: {expression: '5-field cron', startDate?, endDate?, jitterSec?}."
                        ),
                    },
                    "timezone": {"type": "string", "default": "local"},
                    "overlapPolicy": {"type": "string", "enum": ["skip", "queue"], "default": "skip"},
                    "misfirePolicy": {"type": "string", "enum": ["skip", "run_once_if_within"], "default": "skip"},
                    "proxyMode": {"type": "string", "enum": ["inherit", "default", "profile", "direct"]},
                    "proxyId": {"type": "string"},
                    "reason": {"type": "string", "description": "Brief summary of user's schedule request"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "agent_propose_schedule",
            "description": (
                "Propose an interactive confirmable scheduled-task card in chat after dry-run passes when the user has NOT "
                "yet specified a schedule time (or needs to confirm a proposed rule before saving)."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "proxyMode": {"type": "string", "enum": ["inherit", "default", "profile", "direct"]},
                    "proxyId": {"type": "string"},
                    "suggested": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "label": {"type": "string"},
                            "mode": {"type": "string", "enum": ["once", "interval", "window_interval", "cron"]},
                            "config": {"type": "object"},
                            "overlapPolicy": {"type": "string", "enum": ["skip", "queue"]},
                        },
                    },
                    "presets": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["label", "mode", "config"],
                            "properties": {
                                "label": {"type": "string"},
                                "mode": {"type": "string", "enum": ["once", "interval", "window_interval", "cron"]},
                                "config": {"type": "object"},
                                "overlapPolicy": {"type": "string", "enum": ["skip", "queue"]},
                            },
                        },
                    },
                },
            },
        },
    },
]

PROXY_TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "agent_list_proxies",
            "description": "Query configured proxy network profiles from DsCrawler Desktop (passwords stripped).",
            "parameters": {
                "type": "object",
                "properties": {
                    "enabledOnly": {"type": "boolean", "default": True},
                    "groupName": {"type": "string", "description": "Optional group name filter"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "actuator_set_session_proxy",
            "description": (
                "Switch the active Playwright browser & HTTP exploration session proxy to a configured profile, "
                "a custom URL, or back to direct."
            ),
            "parameters": {
                "type": "object",
                "required": ["mode"],
                "properties": {
                    "mode": {"type": "string", "enum": ["profile", "direct", "custom"]},
                    "proxyId": {"type": "string", "description": "Target proxy id (or '__default__') when mode == 'profile'"},
                    "proxyUrl": {"type": "string", "description": "Proxy URL when mode == 'custom'"},
                    "applyScope": {"type": "string", "enum": ["all", "browser_only", "http_only"], "default": "all"},
                    "reopenCurrentUrl": {"type": "boolean", "default": False},
                },
            },
        },
    },
]

_NETWORK_BLOCK_MARKERS = (
    "ERR_CONNECTION_TIMED_OUT",
    "ERR_TIMED_OUT",
    "ERR_CONNECTION_RESET",
    "ERR_CONNECTION_REFUSED",
    "ERR_CONNECTION_CLOSED",
    "ERR_NAME_NOT_RESOLVED",
    "ERR_EMPTY_RESPONSE",
    "ERR_SSL_PROTOCOL_ERROR",
    "ERR_PROXY_CONNECTION_FAILED",
    "ERR_TUNNEL_CONNECTION_FAILED",
    "net::ERR_",
    "chrome-error://",
    "TimeoutError",
    "Timeout ",
    "ConnectError",
    "ConnectTimeout",
    "ReadTimeout",
)


class ActuatorToolkit:
    """Executes Agent tools against a remote or in-process DsCrawler Actuator session."""

    _BUSY_HEADERS = {"X-Geefox-Fail-If-Busy": "1"}

    def __init__(
        self,
        graph_builder: CanvasGraphBuilder,
        actuator_url: str = "http://127.0.0.1:8765",
        session_id: str | None = None,
        workspace_session_id: str | None = None,
        catalog: dict[str, Any] | None = None,
        active_runtime: dict[str, Any] | None = None,
    ) -> None:
        self.graph = graph_builder
        self.actuator_url = actuator_url.rstrip("/")
        self.catalog = catalog or {}
        self._active_runtime = active_runtime
        self._is_extension_runtime = isinstance(active_runtime, dict) and active_runtime.get("kind") == "extension-bridge"
        self._session_id = session_id or f"agent_{uuid.uuid4().hex}"
        self._workspace_session_id = workspace_session_id
        self._lease_id = f"agent-{uuid.uuid4().hex}"
        self._remote_leases: set[str] = set()
        self._lease_task: asyncio.Task | None = None
        self._local_session: BrowserSession | None = None
        self._debug_runner: ActuatorRunner | None = None
        self._last_run: dict[str, Any] | None = None
        self._last_run_ok = False
        self._last_graph: list[Any] | None = None
        self._active_proxy: dict[str, Any] | None = None
        self._last_screenshot_b64: str | None = None

    def _http_client(self, **kwargs: Any) -> httpx.AsyncClient:
        """Build an Actuator client that authenticates to the Desktop sidecar."""
        headers = dict(actuator_auth_headers())
        headers.update(kwargs.pop("headers", {}) or {})
        kwargs.pop("trust_env", None)
        return httpx.AsyncClient(headers=headers, trust_env=False, **kwargs)

    def _graph_state(self) -> list[Any]:
        workflow = self.graph.snapshot_dict()
        return [workflow[key] for key in ("id", "nodes", "edges", "inputs", "stateSchema")]

    @property
    def session_id(self) -> str:
        if self._workspace_session_id:
            return workflow_session_id(self._workspace_session_id, self.graph.workflow.id)
        return self._session_id

    async def switch_workflow(self, workflow: GFlowWorkflow) -> None:
        if self._local_session is not None:
            await self._local_session.close()
            self._local_session = None
        self.graph.workflow = workflow
        self._last_run = None
        self._last_graph = None
        self._last_run_ok = False
        self._debug_runner = None
        self._active_proxy = None
        self._last_screenshot_b64 = None

    async def _use_remote_actuator(self) -> bool:
        if self._local_session is not None:
            return False
        try:
            async with self._http_client(timeout=2.5, trust_env=False) as client:
                resp = await client.put(self._lease_url(self.session_id))
                resp.raise_for_status()
        except httpx.HTTPError:
            if self.session_id in self._remote_leases:
                raise RuntimeError("与 Actuator 的连接中断，无法继续使用原来的浏览器现场。") from None
            return False
        self._remote_leases.add(self.session_id)
        if self._lease_task is None:
            self._lease_task = asyncio.create_task(self._renew_leases())
        return True

    def _lease_url(self, session_id: str) -> str:
        return f"{self.actuator_url}/sessions/{session_id}/leases/{self._lease_id}"

    async def _renew_leases(self) -> None:
        async with self._http_client(timeout=3.0, trust_env=False) as client:
            while True:
                await asyncio.sleep(12)
                await asyncio.gather(*(client.put(self._lease_url(sid)) for sid in self._remote_leases),
                                     return_exceptions=True)

    async def _get_local_session(self) -> BrowserSession:
        if self._local_session is None:
            self._local_session = BrowserSession(session_id=self.session_id, headless=True)
        return self._local_session

    async def close(self) -> None:
        if self._lease_task is not None:
            self._lease_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._lease_task
            self._lease_task = None
        if self._remote_leases:
            async with self._http_client(timeout=3.0, trust_env=False) as client:
                await asyncio.gather(*(client.delete(self._lease_url(sid)) for sid in self._remote_leases),
                                     return_exceptions=True)
            self._remote_leases.clear()
        if self._local_session is not None:
            await self._local_session.close()
            self._local_session = None

    async def execute_tool(
        self,
        name: str,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        """Execute a tool and return `(tool_result_for_llm, graph_patches_for_ui, extra_ui_event)`."""
        if name == "actuator_recon_page":
            return await self._tool_recon_page(args)
        if name == "actuator_interact_and_recon":
            return await self._tool_interact_and_recon(args)
        if name == "actuator_inspect_dom":
            return await self._tool_inspect_dom(args)
        if name == "actuator_inspect_api":
            return await self._tool_inspect_api(args)
        if name == "actuator_view_screenshot":
            return await self._tool_view_screenshot(args)
        if name == "actuator_test_locator":
            return await self._tool_test_locator(args)
        if name == "canvas_set_workflow_meta":
            patches = self.graph.set_meta(str(args.get("name", "爬虫流程")), str(args.get("description", "")))
            return {"ok": True, "name": self.graph.workflow.name}, patches, None
        if name == "canvas_describe_node":
            types_arg = args.get("types")
            if isinstance(types_arg, list) and types_arg:
                specs: dict[str, Any] = {}
                missing: list[str] = []
                for raw_t in types_arg[:12]:
                    nt = str(raw_t).strip()
                    if not nt:
                        continue
                    spec = self.graph.describe_node(nt)
                    if spec is None:
                        missing.append(nt)
                    else:
                        specs[nt] = spec
                return {"ok": True, "specs": specs, "missing": missing}, [], None
            single_type = str(args.get("type") or "").strip()
            if not single_type:
                raise ValueError("请提供 type 或 types 参数。")
            spec = self.graph.describe_node(single_type)
            if spec is None:
                raise ValueError(f"节点类型 {single_type!r} 未注册。")
            return {"ok": True, "spec": spec}, [], None
        if name == "canvas_get_recipe":
            pattern = str(args.get("pattern") or "").strip()
            recipe = get_recipe(pattern)
            if recipe is None:
                return {
                    "ok": False,
                    "error": f"未找到编排模板 {pattern!r}。",
                    "availablePatterns": list(RECIPES.keys()),
                }, [], None
            return {"ok": True, "recipe": recipe}, [], None
        if name == "canvas_get_workflow":
            return {"ok": True, "workflow": self.graph.topology_summary()}, [], None
        if name == "canvas_search_custom_nodes":
            return {"ok": True, "nodes": self.graph.search_custom_nodes(str(args.get("query", "")))}, [], None
        if name == "agent_request_node_setup":
            return self._tool_request_node_setup(args)
        if name == "agent_ask_user":
            return self._tool_ask_user(args)
        if name == "agent_create_schedule":
            return await self._tool_create_schedule(args)
        if name == "agent_propose_schedule":
            return await self._tool_propose_schedule(args)
        if name == "agent_list_proxies":
            return await self._tool_list_proxies(args)
        if name == "actuator_set_session_proxy":
            return await self._tool_set_session_proxy(args)
        if name == "canvas_upsert_node":
            node_type = str(args["type"])
            avail = self.graph.get_node_availability(node_type)
            if avail.get("usable") is False:
                return {
                    "ok": False,
                    "errorCode": "NODE_UNAVAILABLE",
                    "error": f"节点 {node_type} 当前不可用（{avail.get('reason') or '尚未配置或已停用'}）。禁止写入不可用节点，请调用 agent_request_node_setup 引导用户配置并开启该节点。",
                    "availability": avail,
                }, [], None
            checkpoint = self.graph.workflow.model_copy(deep=True)
            try:
                node_dict, patches = self.graph.upsert_node(
                    node_id=str(args["id"]),
                    node_type=str(args["type"]),
                    label=str(args.get("label", "")),
                    slug=str(args.get("slug") or args["id"]),
                    config=dict(args.get("config") or {}),
                    parent_id=args.get("parentId"),
                    connect_from_id=args.get("connectFromId"),
                    connect_from_handle=str(args.get("connectFromHandle", "out")),
                    policy=args.get("policy"),
                )
                issues = self.graph.scope_issues(node_dict["id"])
            except ConnectionScopeError as exc:
                self.graph.workflow = checkpoint
                return {"ok": False, "error": str(exc), "scopeIssues": [exc.issue]}, [], None
            except Exception:
                self.graph.workflow = checkpoint
                raise
            if issues:
                self.graph.workflow = checkpoint
                return {"ok": False, "error": issues[0]["message"], "scopeIssues": issues}, [], None
            parent_id = node_dict["parentId"]
            compiled = compile_workflow(self.graph.workflow)
            return {
                "ok": True,
                "nodeId": node_dict["id"],
                "slug": node_dict["slug"],
                "parentId": parent_id,
                "containerEntry": bool(parent_id and node_dict["id"] in compiled.container_entry_ids(parent_id)),
                "incoming": [
                    {"sourceId": edge.source, "sourceHandle": edge.sourceHandle}
                    for edge in compiled.incoming.get(node_dict["id"], [])
                ],
                "totalNodes": len(self.graph.workflow.nodes),
            }, patches, None
        if name == "canvas_upsert_nodes":
            return self._tool_upsert_nodes(args)
        if name == "canvas_remove_node":
            patches = self.graph.remove_node(str(args["nodeId"]))
            return {"ok": True, "removed": args["nodeId"]}, patches, None
        if name == "actuator_dry_run_workflow":
            return await self._tool_dry_run(args)
        if name == "actuator_get_active_run":
            return await self._tool_get_active_run()
        if name == "actuator_stop_active_run":
            return await self._tool_stop_active_run(args)
        if name == "actuator_inspect_step":
            return self._step_details(self._find_step(args)), [], None
        if name == "actuator_replay_step":
            return await self._tool_replay_step(args)
        if name == "actuator_review_output":
            return self._tool_review_output(args)

        return {"error": f"Unknown tool '{name}'"}, [], None

    @staticmethod
    def _parse_busy_response(resp: httpx.Response) -> dict[str, Any] | None:
        if getattr(resp, "status_code", None) != 409:
            return None
        try:
            payload = resp.json()
        except Exception:
            return None
        detail = payload.get("detail") if isinstance(payload, dict) else None
        if not isinstance(detail, dict) or detail.get("errorCode") != "SESSION_RUN_BUSY":
            return None
        msg = str(detail.get("message") or "当前浏览器会话已有流程正在执行。").strip()
        return {
            "ok": False,
            "status": "busy",
            "stage": "busy",
            "errorCode": "SESSION_RUN_BUSY",
            "error": (
                f"{msg} 如确认需要中止当前运行并接管浏览器，请调用 `actuator_stop_active_run`；"
                "如希望观察进度或交由用户决定，可调用 `actuator_get_active_run` 或先向用户确认。"
            ),
            "activeRun": detail.get("activeRun"),
        }

    async def get_active_run(self) -> dict[str, Any] | None:
        """Lock-free check for an active workflow run on the current browser session."""
        try:
            if not await self._use_remote_actuator():
                return None
            async with self._http_client(timeout=3.0, trust_env=False) as client:
                resp = await client.get(f"{self.actuator_url}/sessions/{self.session_id}/active-run")
                if not resp.is_success:
                    return None
                data = resp.json()
                if isinstance(data, dict) and data.get("hasActiveRun") and isinstance(data.get("activeRun"), dict):
                    return data["activeRun"]
        except (httpx.HTTPError, RuntimeError, ValueError):
            return None
        return None

    async def _tool_get_active_run(
        self,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        if not await self._use_remote_actuator():
            return {"ok": True, "hasActiveRun": False, "executionLocked": False, "activeRun": None}, [], None
        async with self._http_client(timeout=5.0, trust_env=False) as client:
            resp = await client.get(f"{self.actuator_url}/sessions/{self.session_id}/active-run")
            if resp.status_code == 404:
                return {"ok": True, "hasActiveRun": False, "executionLocked": False, "activeRun": None}, [], None
            resp.raise_for_status()
            data = resp.json()
        if isinstance(data, dict):
            return {"ok": True, **data}, [], None
        return {"ok": True, "hasActiveRun": False, "executionLocked": False, "activeRun": None}, [], None

    async def _tool_stop_active_run(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        reason = str(args.get("reason") or "").strip() or None
        request_id = str(args.get("requestId") or "").strip() or None
        if not await self._use_remote_actuator():
            if self._debug_runner is not None:
                self._debug_runner.request_stop()
            res: dict[str, Any] = {
                "ok": True,
                "stopped": False,
                "hadActiveRun": False,
                "lockReleased": True,
                "stoppedRun": None,
                "activeRun": None,
            }
            if reason:
                res["reason"] = reason
            return res, [], None

        payload: dict[str, Any] = {"waitTimeoutSeconds": 5.0}
        if request_id:
            payload["requestId"] = request_id
        async with self._http_client(timeout=12.0, trust_env=False) as client:
            resp = await client.post(
                f"{self.actuator_url}/sessions/{self.session_id}/stop-active-run",
                json=payload,
            )
            if resp.status_code == 404 and request_id:
                fallback = await client.post(f"{self.actuator_url}/runs/{request_id}/stop")
                fallback.raise_for_status()
                data = fallback.json()
                stopping = bool(data.get("stopping")) if isinstance(data, dict) else False
                res = {
                    "ok": True,
                    "stopped": stopping,
                    "hadActiveRun": stopping,
                    "lockReleased": True,
                    "stoppedRun": {"requestId": request_id} if stopping else None,
                    "activeRun": None,
                }
            else:
                resp.raise_for_status()
                raw = resp.json()
                res = raw if isinstance(raw, dict) else {"ok": False, "stopped": False}
        if reason:
            res["reason"] = reason
        return res, [], None

    @staticmethod
    def _is_network_blocked_error(err: BaseException | str) -> bool:
        text = str(err or "")
        return any(marker in text for marker in _NETWORK_BLOCK_MARKERS)

    @staticmethod
    def _is_network_blocked_report(report: dict[str, Any]) -> bool:
        dom = report.get("dom") if isinstance(report.get("dom"), dict) else {}
        url = str(dom.get("url") or "")
        return url.startswith("chrome-error://")

    @staticmethod
    def _sort_proxy_candidates(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
        def _key(c: dict[str, Any]) -> tuple[int, int, float]:
            lt = c.get("lastTest") if isinstance(c.get("lastTest"), dict) else {}
            if lt.get("ok") is True:
                health_rank = 0
            elif not lt:
                health_rank = 1
            else:
                health_rank = 2
            lat = lt.get("latencyMs")
            lat_val = float(lat) if isinstance(lat, (int, float)) else 999999.0
            return (0 if c.get("isDefault") else 1, health_rank, lat_val)

        return sorted(candidates, key=_key)

    async def _fetch_desktop_proxies(
        self,
        *,
        enabled_only: bool = True,
        group_name: str | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, str] = {"enabledOnly": "true" if enabled_only else "false"}
        if group_name and group_name.strip():
            params["groupName"] = group_name.strip()
        try:
            async with self._http_client(timeout=4.0, trust_env=False) as client:
                resp = await client.get(f"{self.actuator_url}/desktop/proxies", params=params)
                if resp.is_success:
                    data = resp.json()
                    items = data.get("proxies") if isinstance(data, dict) else None
                    if isinstance(items, list):
                        return [p for p in items if isinstance(p, dict)]
        except Exception:
            pass
        return []

    async def _tool_list_proxies(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        enabled_only = bool(args.get("enabledOnly", True))
        group_name = str(args.get("groupName") or "").strip() or None
        proxies = await self._fetch_desktop_proxies(enabled_only=enabled_only, group_name=group_name)
        return {"ok": True, "proxies": proxies, "count": len(proxies)}, [], None

    async def _tool_set_session_proxy(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        if self._is_extension_runtime:
            return (
                {
                    "ok": False,
                    "errorCode": "PROXY_UNSUPPORTED_IN_EXTENSION_MODE",
                    "error": "当前为「DsCrawler 插件连接」真实浏览器模式，沿用用户浏览器现有网络环境，不支持动态切换代理。",
                },
                [],
                None,
            )
        mode = str(args.get("mode") or "direct").strip().lower()
        proxy_id = str(args.get("proxyId") or "").strip() or None
        proxy_url = str(args.get("proxyUrl") or "").strip() or None
        apply_scope = str(args.get("applyScope") or "all").strip().lower()
        reopen = bool(args.get("reopenCurrentUrl", False))

        if await self._use_remote_actuator():
            body = {
                "mode": mode,
                "proxyId": proxy_id,
                "proxyUrl": proxy_url,
                "applyScope": apply_scope,
                "preserveBrowserState": True,
                "reopenCurrentUrl": reopen,
            }
            async with self._http_client(timeout=25.0, trust_env=False) as client:
                resp = await client.put(
                    f"{self.actuator_url}/sessions/{self.session_id}/proxy",
                    json=body,
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                if not resp.is_success:
                    try:
                        detail = resp.json().get("detail")
                    except Exception:
                        detail = resp.text
                    raise RuntimeError(str(detail or f"切换代理失败（HTTP {resp.status_code}）。"))
                res = resp.json()
        else:
            from geefox_actuator.browser.proxy import ProxySpec, parse_proxy_url

            sess = await self._get_local_session()
            spec: ProxySpec | None = None
            if mode == "custom" and proxy_url:
                spec = parse_proxy_url(proxy_url, name="自定义代理")
            elif mode == "profile":
                proxies = await self._fetch_desktop_proxies(enabled_only=True)
                matched = next(
                    (p for p in proxies if (proxy_id == "__default__" and p.get("isDefault")) or p.get("id") == proxy_id),
                    None,
                )
                if matched is None:
                    raise RuntimeError("找不到或未启用目标代理配置。")
                spec = ProxySpec.from_dict(matched)
            res = await sess.switch_proxy(spec, apply_scope=apply_scope, preserve_state=True, reopen_url=reopen)

        if mode == "direct":
            self._active_proxy = None
        else:
            self._active_proxy = {
                "id": res.get("id") or proxy_id,
                "name": res.get("name"),
                "protocol": res.get("protocol"),
                "host": res.get("host"),
                "port": res.get("port"),
                "countryCode": res.get("countryCode"),
                "timezone": res.get("timezone"),
                "exitIp": res.get("exitIp"),
            }
        return {"ok": True, **res}, [], None

    async def _tool_recon_page(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        req_body: dict[str, Any] = {
            "url": args.get("url"),
            "waitUntil": args.get("waitUntil", "domcontentloaded"),
            "settleMs": int(args.get("settleMs", 1200)),
        }
        explicit_mode = str(args.get("proxyMode") or "").strip().lower() or None
        explicit_pid = str(args.get("proxyId") or "").strip() or None
        if explicit_pid and not explicit_mode:
            explicit_mode = "profile"
        if not self._is_extension_runtime:
            if explicit_mode is not None:
                req_body["proxyMode"] = explicit_mode
            if explicit_pid is not None:
                req_body["proxyId"] = explicit_pid

        is_remote = await self._use_remote_actuator()
        recon_timeout = 60.0 if self._is_extension_runtime else 45.0

        async def _attempt_recon(payload: dict[str, Any]) -> dict[str, Any]:
            if is_remote:
                async with self._http_client(timeout=recon_timeout, trust_env=False) as client:
                    resp = await client.post(
                        f"{self.actuator_url}/sessions/{self.session_id}/recon",
                        json=payload,
                        headers=self._BUSY_HEADERS,
                    )
                    if busy := self._parse_busy_response(resp):
                        return {"_geefox_busy": busy}
                    if not resp.is_success:
                        try:
                            detail = resp.json().get("detail")
                        except Exception:
                            detail = resp.text
                        raise RuntimeError(str(detail or f"Recon 失败（HTTP {resp.status_code}）"))
                    return resp.json()
            sess = await self._get_local_session()
            rep = await sess.recon_page(
                url=payload["url"],
                wait_until=payload["waitUntil"],
                settle_ms=payload["settleMs"],
            )
            rep["proxy"] = sess.active_browser_proxy.to_summary_dict() if sess.active_browser_proxy else None
            return rep

        report: dict[str, Any] | None = None
        first_err: Exception | None = None
        auto_switched = False
        fallback_note = ""

        try:
            report = await _attempt_recon(req_body)
            if isinstance(report, dict) and "_geefox_busy" in report:
                return report["_geefox_busy"], [], None
            if self._is_network_blocked_report(report):
                raise RuntimeError("页面渲染进入错误页（chrome-error://），直连可能被阻断")
        except Exception as exc:
            first_err = exc
            allow_fallback = (
                not self._is_extension_runtime
                and is_remote
                and explicit_mode != "direct"
                and explicit_pid is None
                and self._active_proxy is None
                and self._is_network_blocked_error(exc)
            )
            if not allow_fallback:
                raise
            candidates = self._sort_proxy_candidates(await self._fetch_desktop_proxies(enabled_only=True))
            if not candidates:
                raise
            last_proxy_err: Exception = exc
            succeeded_report: dict[str, Any] | None = None
            tried = 0
            for cand in candidates[:3]:
                tried += 1
                cand_payload = {
                    **req_body,
                    "proxyMode": "profile",
                    "proxyId": cand["id"],
                }
                try:
                    cand_rep = await _attempt_recon(cand_payload)
                    if isinstance(cand_rep, dict) and "_geefox_busy" in cand_rep:
                        return cand_rep["_geefox_busy"], [], None
                    if self._is_network_blocked_report(cand_rep):
                        last_proxy_err = RuntimeError("页面通过该代理仍停留在 chrome-error://")
                        continue
                    self._active_proxy = cand_rep.get("proxy") or {
                        "id": cand["id"],
                        "name": cand.get("name") or f"{cand['host']}:{cand['port']}",
                        "protocol": cand.get("protocol"),
                        "host": cand.get("host"),
                        "port": cand.get("port"),
                    }
                    auto_switched = True
                    fallback_note = (
                        f"直连探测遇阻，已自动切换至代理「{self._active_proxy.get('name')}」并探测成功；"
                        f"后续构建 flow.start / net.http_request 时请设置 proxyMode='profile'、proxyProfileId='{cand['id']}'。"
                    )
                    succeeded_report = cand_rep
                    break
                except Exception as cand_exc:
                    last_proxy_err = cand_exc
            if succeeded_report is None:
                with suppress(Exception):
                    async with self._http_client(timeout=10.0, trust_env=False) as client:
                        await client.put(
                            f"{self.actuator_url}/sessions/{self.session_id}/proxy",
                            json={"mode": "direct"},
                        )
                self._active_proxy = None
                raise RuntimeError(
                    f"直连及 {tried} 个启用代理均无法连通目标网址：{last_proxy_err}"
                ) from last_proxy_err
            report = succeeded_report

        if not auto_switched:
            if explicit_mode == "direct":
                self._active_proxy = None
            elif isinstance(report.get("proxy"), dict) and report["proxy"].get("id"):
                self._active_proxy = report["proxy"]

        self._last_screenshot_b64 = report.get("screenshotBase64")

        # Strip screenshot bytes from LLM context to keep token budget lean while forwarding summary to UI
        llm_summary: dict[str, Any] = {
            "sessionId": report.get("sessionId"),
            "dom": report.get("dom"),
            "capturedJsonApis": report.get("capturedJsonApis", []),
        }
        if isinstance(report.get("diagnostics"), dict) and report["diagnostics"]:
            llm_summary["diagnostics"] = report["diagnostics"]
        recs = suggest_recipes_for_recon(llm_summary)
        if recs:
            llm_summary["recommendedRecipes"] = recs
        if self._active_proxy is not None:
            llm_summary["proxyUsed"] = self._active_proxy
        if auto_switched:
            llm_summary["autoProxySwitched"] = True
            llm_summary["proxyFallbackNote"] = fallback_note
        ui_evt = {
            "type": "recon_summary",
            "recon": dict(llm_summary),
        }
        return llm_summary, [], ui_evt

    def _tool_upsert_nodes(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        raw_nodes = args.get("nodes")
        if not isinstance(raw_nodes, list) or not raw_nodes:
            return {"ok": False, "error": "nodes 必须是非空数组。", "failedIndex": 0}, [], None

        for idx, item in enumerate(raw_nodes):
            if not isinstance(item, dict):
                return {"ok": False, "error": f"第 {idx} 项节点定义必须是对象。", "failedIndex": idx}, [], None
            node_type = str(item.get("type") or "").strip()
            node_id = str(item.get("id") or "").strip() or None
            if node_type:
                avail = self.graph.get_node_availability(node_type)
                if avail.get("usable") is False:
                    return {
                        "ok": False,
                        "errorCode": "NODE_UNAVAILABLE",
                        "failedIndex": idx,
                        "failedNodeId": node_id,
                        "error": f"节点 {node_type} 当前不可用（{avail.get('reason') or '尚未配置或已停用'}）。禁止写入不可用节点，请调用 agent_request_node_setup 引导用户配置并开启该节点。",
                        "availability": avail,
                    }, [], None

        try:
            summaries, patches = self.graph.upsert_nodes(raw_nodes)
        except BatchUpsertError as exc:
            return {
                "ok": False,
                "error": str(exc),
                "failedIndex": exc.failed_index,
                "failedNodeId": exc.failed_node_id,
                "scopeIssues": exc.scope_issues,
            }, [], None

        return {
            "ok": True,
            "count": len(summaries),
            "nodes": summaries,
            "totalNodes": len(self.graph.workflow.nodes),
        }, patches, None

    async def _tool_inspect_dom(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        selector = str(args.get("selector") or "body")
        max_depth = int(args.get("maxDepth", 4))
        max_children = int(args.get("maxChildren", 12))
        include_attrs = bool(args.get("includeAttributes", True))
        frame_chain = list(args.get("frameChain") or [])

        if await self._use_remote_actuator():
            payload = {
                "selector": selector,
                "maxDepth": max_depth,
                "maxChildren": max_children,
                "includeAttributes": include_attrs,
                "frameChain": frame_chain,
            }
            async with self._http_client(timeout=20.0, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/sessions/{self.session_id}/inspect-dom",
                    json=payload,
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                resp.raise_for_status()
                res = resp.json()
        else:
            sess = await self._get_local_session()
            res = await sess.inspect_dom(
                selector=selector,
                max_depth=max_depth,
                max_children=max_children,
                include_attributes=include_attrs,
                frame_chain=frame_chain,
            )
        return res, [], None

    async def _tool_inspect_api(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        url_pattern = str(args.get("urlPattern") or "")
        include_sample = bool(args.get("includeSample", True))
        limit = int(args.get("limit", 5))

        if await self._use_remote_actuator():
            payload = {
                "urlPattern": url_pattern,
                "includeSample": include_sample,
                "limit": limit,
            }
            async with self._http_client(timeout=15.0, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/sessions/{self.session_id}/inspect-api",
                    json=payload,
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                resp.raise_for_status()
                res = resp.json()
        else:
            sess = await self._get_local_session()
            res = sess.inspect_captured_apis(
                url_pattern=url_pattern,
                include_sample=include_sample,
                limit=limit,
            )
        return res, [], None

    async def _tool_view_screenshot(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        quality = min(95, max(20, int(args.get("quality", 65))))
        reason = str(args.get("reason") or "视觉分析当前页面").strip()
        shot: str | None = None
        current_url = ""

        if await self._use_remote_actuator():
            async with self._http_client(timeout=15.0, trust_env=False) as client:
                resp = await client.get(
                    f"{self.actuator_url}/sessions/{self.session_id}/screenshot",
                    params={"quality": quality},
                )
                if resp.is_success:
                    data = resp.json()
                    shot = data.get("screenshotBase64")
                    current_url = str(data.get("url") or "")
        else:
            sess = await self._get_local_session()
            if sess.is_started:
                shot = await sess.capture_viewport_base64(quality=quality)
                with suppress(RuntimeError):
                    current_url = sess.current_page.url

        if not shot and self._last_screenshot_b64:
            shot = self._last_screenshot_b64
        if not shot:
            return {
                "ok": False,
                "error": "当前浏览器还没有可截取的页面，请先调用 actuator_recon_page 打开目标页面。",
            }, [], None

        self._last_screenshot_b64 = shot
        return (
            {
                "ok": True,
                "url": current_url,
                "hasScreenshot": True,
                "note": "已获取当前浏览器视口截图并附在上下文中；请结合截图识别登录墙、弹窗遮挡、验证码或布局。",
            },
            [],
            {
                "type": "_vision_attachment",
                "imageBase64": shot,
                "url": current_url,
                "reason": reason,
            },
        )

    async def _tool_interact_and_recon(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        action = str(args.get("actionType", "click"))
        strategy = str(args.get("strategy", "css"))
        selector = str(args.get("selector", ""))
        role_name = str(args.get("roleName", ""))
        has_text = str(args.get("hasText", ""))
        text = str(args.get("text", ""))
        press_enter = bool(args.get("pressEnter", False))
        url = str(args.get("url", ""))
        wait_ms = int(args.get("waitMs", 900))
        frame_chain = list(args.get("frameChain") or [])

        interaction_result: dict[str, Any]
        if await self._use_remote_actuator():
            interact_payload = {
                "actionType": action,
                "strategy": strategy,
                "selector": selector,
                "roleName": role_name,
                "hasText": has_text,
                "text": text,
                "pressEnter": press_enter,
                "url": url,
                "waitMs": wait_ms,
                "frameChain": frame_chain,
            }
            async with self._http_client(timeout=35.0, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/sessions/{self.session_id}/interact",
                    json=interact_payload,
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                if resp.status_code == 404:
                    # Graceful fallback if connected to an older actuator server without /interact
                    step_node = self._legacy_interact_step_node(action, selector, url)
                    mini_wf = {"version": "1.0", "id": "probe_wf", "name": "Probe", "nodes": [step_node], "edges": []}
                    step_resp = await client.post(
                        f"{self.actuator_url}/sessions/{self.session_id}/step",
                        json={"workflow": mini_wf, "nodeId": "_probe"},
                        headers=self._BUSY_HEADERS,
                    )
                    if busy := self._parse_busy_response(step_resp):
                        return busy, [], None
                    if not step_resp.is_success:
                        interaction_result = {"ok": False, "actionType": action, "error": step_resp.text}
                    else:
                        step_data = step_resp.json()
                        tr_err = (step_data.get("trace") or {}).get("error")
                        interaction_result = {
                            "ok": not bool(tr_err),
                            "actionType": action,
                            "currentUrl": step_data.get("pageUrl", ""),
                            **({"error": tr_err} if tr_err else {}),
                        }
                elif not resp.is_success:
                    try:
                        detail = resp.json().get("detail")
                    except Exception:
                        detail = resp.text
                    raise RuntimeError(str(detail or f"交互动作执行失败（HTTP {resp.status_code}）"))
                else:
                    interaction_result = resp.json()
        else:
            sess = await self._get_local_session()
            interaction_result = await sess.interact_probe(
                action_type=action,
                strategy=strategy,
                selector=selector,
                role_name=role_name,
                has_text=has_text,
                text=text,
                press_enter=press_enter,
                url=url,
                wait_ms=wait_ms,
                frame_chain=frame_chain,
            )

        settle_ms = min(max(wait_ms, 200), 3000) if interaction_result.get("ok", True) else 0
        summary, patches, ui_evt = await self._tool_recon_page({"settleMs": settle_ms})
        summary["interactionResult"] = interaction_result
        summary["ok"] = bool(interaction_result.get("ok", True))
        if not summary["ok"]:
            summary["error"] = interaction_result.get("error") or "交互动作执行失败。"
        return summary, patches, ui_evt

    @staticmethod
    def _legacy_interact_step_node(action: str, selector: str, url: str) -> dict[str, Any]:
        if action == "goto":
            return {
                "id": "_probe",
                "slug": "probe",
                "type": "page.navigate",
                "label": "探测跳转",
                "position": {"x": 0, "y": 0},
                "config": {"action": "goto", "url": url, "waitUntil": "domcontentloaded"},
            }
        if action == "goBack":
            return {
                "id": "_probe",
                "slug": "probe",
                "type": "page.navigate",
                "label": "探测后退",
                "position": {"x": 0, "y": 0},
                "config": {"action": "goBack", "waitUntil": "domcontentloaded"},
            }
        if action == "scrollBottom":
            return {
                "id": "_probe",
                "slug": "probe",
                "type": "interact.scroll_mouse",
                "label": "探测触底滚动",
                "position": {"x": 0, "y": 0},
                "config": {"action": "scrollToBottomUntilIdle", "maxScrolls": 3, "scrollPauseMs": 700},
            }
        if action == "removeOverlay":
            return {
                "id": "_probe",
                "slug": "probe",
                "type": "interact.dom_patch",
                "label": "清理遮挡",
                "position": {"x": 0, "y": 0},
                "config": {"action": "removeElements", "locator": {"strategy": "css", "selector": selector, "nth": "all"}},
            }
        return {
            "id": "_probe",
            "slug": "probe",
            "type": "interact.click",
            "label": "探测点击",
            "position": {"x": 0, "y": 0},
            "config": {"locator": {"strategy": "css", "selector": selector, "nth": "first"}, "awaitNavigation": True},
        }

    async def _tool_test_locator(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        loc = {
            "strategy": args.get("strategy", "css"),
            "selector": args.get("selector", ""),
            "roleName": args.get("roleName", ""),
            "hasText": args.get("hasText", ""),
            "frameChain": args.get("frameChain", []),
            "nth": "all",
        }
        if await self._use_remote_actuator():
            async with self._http_client(timeout=20.0, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/sessions/{self.session_id}/test-locator",
                    json={"locator": loc, "captureScreenshot": True},
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                resp.raise_for_status()
                res = resp.json()
        else:
            sess = await self._get_local_session()
            res = (await sess.test_locator(loc, capture_screenshot=False)).model_dump()

        res.pop("screenshotBase64", None)
        res["ok"] = bool(res["matchedCount"]) and not res.get("error")
        if not res["ok"] and not res.get("error"):
            res["error"] = "定位器未命中，请检查当前页面和选择器。"
        return res, [], None

    def _find_step(self, args: dict[str, Any]) -> dict[str, Any]:
        if self._last_run is None:
            raise ValueError("没有可读取的试跑结果，请先试跑当前流程。")
        node_id = args["nodeId"]
        iteration = args.get("iteration")
        matching = [
            trace for trace in self._last_run["traces"]
            if node_id in (trace["nodeId"], trace["slug"]) and (iteration is None or trace.get("iteration") == iteration)
        ]
        if not matching:
            raise ValueError(f"最近一次试跑没有执行步骤 {node_id!r}。请检查它的上游或指定迭代。")
        return next((step for step in matching if step.get("error")), matching[-1])

    def _step_details(self, trace: dict[str, Any]) -> dict[str, Any]:
        result = {
            key: trace.get(key) for key in
            ("nodeId", "slug", "label", "status", "pageUrl", "iteration", "diagnostics", "inputPreview")
        }
        result["stepError"] = sample_value(trace.get("error"))
        text_previews: list[dict[str, Any]] = []
        result["outputSample"] = sample_value(trace.get("output"), text_previews=text_previews)
        if text_previews:
            result["textPreviews"] = text_previews
        result["hasReplayCheckpoint"] = bool(self._step_checkpoint(trace))
        children = trace.get("children") or []
        if children:
            important = sorted(enumerate(children), key=lambda item: item[1].get("status") != "error")[:5]
            result["internalSteps"] = [self._step_details(child) for _, child in sorted(important)]
        return result

    def _step_checkpoint(self, trace: dict[str, Any]) -> str | None:
        if checkpoint := trace.get("checkpointId"):
            return checkpoint
        for child in reversed(trace.get("children") or []):
            if child.get("status") == "error" and (checkpoint := self._step_checkpoint(child)):
                return checkpoint
        return None

    async def _tool_replay_step(self, args: dict[str, Any]):
        step = self._find_step(args)
        checkpoint_id = self._step_checkpoint(step)
        if not checkpoint_id:
            raise ValueError("这个步骤没有失败检查点。请先试跑，或用 inspect_step 查看已有输出。")
        node_id = step["nodeId"]
        if self._debug_runner is not None:
            checkpoint = self._debug_runner.checkpoints.get(checkpoint_id)
            if checkpoint is None:
                raise ValueError("步骤检查点已失效，请重新试跑。")
            sess = await self._get_local_session()
            runner = ActuatorRunner(capture_step_inputs=True, allow_output_delivery=False)
            trace, recovery = await runner.replay_single_step(self.graph.workflow, node_id, sess, checkpoint)
            raw = trace.model_dump()
        else:
            async with self._http_client(timeout=55.0, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/sessions/{self.session_id}/replay-step",
                    json={"workflow": self.graph.snapshot_dict(), "nodeId": node_id, "checkpointId": checkpoint_id},
                    headers=self._BUSY_HEADERS,
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                if resp.status_code in (404, 409):
                    raise ValueError(resp.json()["detail"])
                resp.raise_for_status()
                data = resp.json()
                raw, recovery = data["trace"], data["pageRecovery"]
        verified = raw["status"] == "success"
        details = self._step_details(raw)
        details.update(ok=verified, error=None if verified else details["stepError"], pageRecovery=recovery,
                       inputSource="previous_dry_run", hasReplayCheckpoint=False)
        if raw["nodeType"] == "page.tab_scope":
            details["replayMode"] = "tab_open"
        patches = [{"op": "pin_sample_output", "nodeId": node_id, "sampleOutput": raw["output"]}] if verified and step.get("checkpointId") else []
        return details, patches, None

    def _tool_request_node_setup(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        summary = str(args.get("summary") or "以下节点需要在节点管理器中完成配置并启用后才可继续。").strip()
        pkg_map = {p["id"]: p for p in (self.catalog.get("packages") or []) if isinstance(p, dict) and p.get("id")}
        raw_nodes = args.get("nodes") or []
        seen: set[str] = set()
        enriched: list[dict[str, Any]] = []
        for item in raw_nodes:
            if not isinstance(item, dict) or not item.get("nodeType"):
                continue
            nt = str(item["nodeType"]).strip()
            if nt in seen:
                continue
            seen.add(nt)
            spec = self.graph.describe_node(nt) or {}
            avail = self.graph.get_node_availability(nt)
            cfg_target = avail.get("configTarget") if isinstance(avail.get("configTarget"), dict) else {}
            pkg_id = str(item.get("packageId") or spec.get("managerPackageId") or spec.get("packageId") or cfg_target.get("packageId") or "builtin.core")
            pkg_meta = pkg_map.get(pkg_id, {})
            enriched.append({
                "nodeType": nt,
                "label": spec.get("label") or nt,
                "packageId": pkg_id,
                "packageName": pkg_meta.get("name") or pkg_id,
                "status": avail.get("status", "needs_config"),
                "usable": bool(avail.get("usable", False)),
                "missingFields": list(avail.get("missingFields") or []),
                "requiredAction": str(item.get("requiredAction") or "configure_and_enable"),
                "reason": str(item.get("reason") or avail.get("reason") or ""),
            })
        payload = {
            "summary": summary,
            "nodes": enriched,
            "canProceedWithout": bool(args.get("canProceedWithout", False)),
        }
        return {
            "ok": True,
            "awaitingUser": True,
            "summary": summary,
            "nodes": enriched,
            "instruction": "已向用户展示节点配置引导卡片。请简短说明需要在节点管理器完成哪些配置，然后结束本轮回复等待用户操作。",
        }, [], {"type": "node_setup_required", "payload": payload}

    def _tool_ask_user(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        title = str(args.get("title") or "请确认以下流程方案选项").strip()
        description = str(args.get("description") or "").strip()
        questions: list[dict[str, Any]] = []
        for idx, q in enumerate(args.get("questions") or []):
            if not isinstance(q, dict) or not q.get("question"):
                continue
            opts = [
                {
                    "value": str(o.get("value") or o.get("label") or ""),
                    "label": str(o.get("label") or o.get("value") or ""),
                    "description": str(o.get("description") or ""),
                    "recommended": bool(o.get("recommended", False)),
                }
                for o in (q.get("options") or [])
                if isinstance(o, dict) and (o.get("value") or o.get("label"))
            ]
            if not opts:
                continue
            questions.append({
                "id": str(q.get("id") or f"q_{idx + 1}"),
                "question": str(q["question"]),
                "multiSelect": bool(q.get("multiSelect", False)),
                "allowCustom": bool(q.get("allowCustom", True)),
                "options": opts,
            })
        if not questions:
            raise ValueError("agent_ask_user 至少需要包含一个有效问题及选项。")
        payload = {
            "title": title,
            "description": description,
            "questions": questions,
        }
        return {
            "ok": True,
            "awaitingUser": True,
            "title": title,
            "questionCount": len(questions),
            "instruction": "已向用户展示交互选择卡片。请简短提示用户点选后即可继续，然后结束本轮回复等待用户输入。",
        }, [], {"type": "user_question", "payload": payload}

    def _tool_review_output(self, args: dict[str, Any]):
        review = OutputReview.model_validate(args)
        if self._last_run is None or review.runId != self._last_run["runId"] or self._last_graph != self._graph_state():
            raise ValueError("请先试跑当前版本，再使用最新 runId 验收。")
        if not self._last_run_ok:
            raise ValueError("最近一次试跑未通过，请先修复并复跑。")
        expects_data = any(
            not node.disabled and (node.type.startswith("extract.") or node.type == "output.emit")
            for node in self.graph.workflow.nodes
        )
        report = review_output(review, self._last_run, expects_data)
        return report, [], {"type": "output_review", "report": report}

    async def _tool_dry_run(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        cap = min(10, max(1, int(args.get("maxIterationsCap", 2))))
        self._last_run_ok = False
        scope_issues = self.graph.scope_issues()
        if scope_issues:
            report = {"ok": False, "status": "failed", "stage": "preflight",
                      "error": scope_issues[0]["message"], "scopeIssues": scope_issues}
            return report, [], {"type": "dry_run_report", "report": report}
        graph = self._graph_state()
        wf_dict = self.graph.snapshot_dict()
        has_output = any(node["type"] == "output.emit" and not node.get("disabled") for node in wf_dict["nodes"])

        max_cp_timeout = max(
            (
                int((n.get("config") or {}).get("timeoutSeconds") or 300)
                for n in wf_dict["nodes"]
                if n.get("type") == "control.human_checkpoint" and not n.get("disabled")
            ),
            default=0,
        )
        run_timeout = max(90.0, float(max_cp_timeout) + 60.0) if max_cp_timeout else 90.0

        if await self._use_remote_actuator():
            self._debug_runner = None
            async with self._http_client(timeout=run_timeout, trust_env=False) as client:
                resp = await client.post(
                    f"{self.actuator_url}/runs",
                    json={
                        "workflow": wf_dict,
                        "sessionId": self.session_id,
                        "headless": True,
                        "captureStepFrames": True,
                        "captureStepInputs": True,
                        "maxIterationsCap": cap,
                        "autoSkipHumanCheckpoints": False,
                        "requestId": f"agent_dry_{uuid.uuid4().hex[:12]}",
                        "source": "agent_dry_run",
                        "failIfBusy": True,
                    },
                )
                if busy := self._parse_busy_response(resp):
                    return busy, [], None
                status_code = getattr(resp, "status_code", None)
                if status_code is not None and status_code >= 400:
                    try:
                        detail = resp.json().get("detail")
                    except Exception:
                        detail = getattr(resp, "text", None)
                    raise RuntimeError(str(detail or f"试跑执行失败（HTTP {status_code}）"))
                resp.raise_for_status()
                run_res = resp.json()
        else:
            sess = await self._get_local_session()
            runner = ActuatorRunner(
                headless=True,
                max_iterations_cap=cap,
                capture_step_inputs=True,
                allow_output_delivery=False,
                auto_skip_human_checkpoint=False,
            )
            run_res = (await runner.run(wf_dict, session=sess)).model_dump()
            self._debug_runner = runner

        traces = run_res.get("traces") or []
        # Emit pin_sample_output patches so Orchestrator populates live Variable Picker samples!
        patches: list[dict[str, Any]] = []
        extraction_samples: dict[str, Any] = {}
        for trace in traces:
            if trace.get("status") == "success" and trace.get("output") is not None:
                output = trace["output"]
                patches.append({
                    "op": "pin_sample_output",
                    "nodeId": trace["nodeId"],
                    "sampleOutput": output,
                })
                if trace.get("nodeType") == "extract.structured" and isinstance(output, dict):
                    rows = output.get("items") if "count" in output else None
                    first = next(iter(rows), {}) if isinstance(rows, list) else output
                    if isinstance(first, dict):
                        extraction_samples.setdefault(trace["slug"], {
                            "count": len(rows) if isinstance(rows, list) else int(has_sample(first)),
                            "keys": list(first)[:20],
                            "links": {key: str(value)[:240] for key, value in first.items()
                                      if key in ("url", "href", "link")},
                        })

        datasets = run_res.get("datasets") or {}
        dataset_preview = {name: preview_rows(rows) for name, rows in datasets.items()}
        execution_status = run_res["status"]
        error = run_res.get("error")
        if execution_status != "completed":
            error = error or f"试跑执行未完成（{execution_status}）。"
        elif has_output and not any(has_sample(rows) for rows in datasets.values()):
            error = "试跑没有产出有效记录。请检查列表提取、循环输入和 output.emit 的来源绑定。"
        elif not has_output and extraction_samples and not any(s["count"] for s in extraction_samples.values()):
            error = "结构化提取没有返回有效样本，请重新核对定位器和字段。"

        failed = next((step for step in traces if step.get("error")), None)
        failed_step = {**self._step_details(failed), "error": sample_value(failed["error"])} if failed else None
        self._last_run = run_res
        self._last_graph = graph
        self._last_run_ok = not error
        compact_report = {
            "ok": not error,
            "status": "failed" if error else execution_status,
            "executionStatus": execution_status,
            "durationMs": run_res.get("durationMs"),
            "error": error,
            "runId": run_res["runId"],
            "maxIterationsCap": cap,
            "failedStep": failed_step,
            "extractionSamples": extraction_samples,
            "datasets": dataset_preview,
            "outputSamples": output_samples(run_res),
            "stateCounts": {
                k: len(v) if isinstance(v, list) else 1
                for k, v in (run_res.get("state") or {}).items()
            },
            "stepSummary": [
                {key: t.get(key) for key in ("nodeId", "slug", "status", "iteration")}
                for t in traces[:60]
            ],
        }
        if error:
            compact_report["workflowTopology"] = self.graph.topology_summary()
        # Ensure JSON-serializable compactness
        compact_report = json.loads(json.dumps(compact_report, ensure_ascii=False, default=str))
        # The workbench needs complete records and trace details. Keep them out of the model's tool result.
        receipt = {
            "runId": run_res["runId"],
            "status": execution_status,
            "traces": traces,
            "datasets": datasets,
        }
        return compact_report, patches, {"type": "dry_run_report", "report": compact_report, "run": receipt}

    async def _preview_schedule_draft(
        self,
        client: httpx.AsyncClient,
        draft: dict[str, Any],
        *,
        strict: bool = False,
    ) -> dict[str, Any]:
        enriched = deepcopy(draft)
        try:
            resp = await client.post(
                f"{self.actuator_url}/desktop/schedules/preview",
                json={
                    "mode": draft.get("mode"),
                    "config": draft.get("config") or {},
                    "timezone": draft.get("timezone") or "local",
                    "count": 5,
                },
            )
            if resp.is_success:
                data = resp.json()
                enriched["config"] = data.get("config", enriched.get("config") or {})
                enriched["summary"] = data.get("summary") or enriched.get("label") or ""
                enriched["nextRuns"] = data.get("nextRuns") or []
            elif strict:
                detail = resp.json().get("detail") if "application/json" in resp.headers.get("content-type", "") else resp.text
                raise ValueError(str(detail or f"计划规则校验失败（HTTP {resp.status_code}）。"))
        except httpx.HTTPError as exc:
            if strict:
                raise ValueError(f"无法校验计划规则：{exc}") from exc
        return enriched

    async def _resolve_schedule_proxy(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        req = args if isinstance(args, dict) else {}
        explicit_mode = str(req.get("proxyMode") or "").strip().lower()
        explicit_id = str(req.get("proxyId") or "").strip() or None
        if explicit_id and not explicit_mode:
            explicit_mode = "profile"

        if explicit_mode == "direct":
            return {"proxyMode": "direct", "proxyId": None, "proxyName": "强制直连"}
        if explicit_mode == "default":
            proxies = await self._fetch_desktop_proxies(enabled_only=True)
            default_item = next((p for p in proxies if p.get("isDefault")), None)
            pname = f"默认 · {default_item['name']}" if default_item else "使用默认代理"
            return {"proxyMode": "default", "proxyId": None, "proxyName": pname}
        if explicit_mode == "profile" and explicit_id:
            if explicit_id == "__default__":
                proxies = await self._fetch_desktop_proxies(enabled_only=True)
                default_item = next((p for p in proxies if p.get("isDefault")), None)
                pname = f"默认 · {default_item['name']}" if default_item else "使用默认代理"
                return {"proxyMode": "default", "proxyId": None, "proxyName": pname}
            proxies = await self._fetch_desktop_proxies(enabled_only=True)
            item = next((p for p in proxies if p.get("id") == explicit_id), None)
            return {
                "proxyMode": "profile",
                "proxyId": explicit_id,
                "proxyName": item.get("name") if item else explicit_id,
            }

        if isinstance(self._active_proxy, dict) and self._active_proxy.get("id"):
            return {
                "proxyMode": "profile",
                "proxyId": str(self._active_proxy["id"]),
                "proxyName": self._active_proxy.get("name") or str(self._active_proxy["id"]),
            }

        for node in self.graph.workflow.nodes:
            if node.disabled or node.type != "flow.start":
                continue
            cfg = node.config or {}
            pm = str(cfg.get("proxyMode") or "").strip().lower()
            pid = str(cfg.get("proxyProfileId") or "").strip()
            if pm == "profile" and pid:
                if pid == "__default__":
                    proxies = await self._fetch_desktop_proxies(enabled_only=True)
                    default_item = next((p for p in proxies if p.get("isDefault")), None)
                    pname = f"默认 · {default_item['name']}" if default_item else "使用默认代理"
                    return {"proxyMode": "default", "proxyId": None, "proxyName": pname}
                proxies = await self._fetch_desktop_proxies(enabled_only=True)
                item = next((p for p in proxies if p.get("id") == pid), None)
                return {
                    "proxyMode": "profile",
                    "proxyId": pid,
                    "proxyName": item.get("name") if item else pid,
                }
            if pm == "direct":
                return {"proxyMode": "direct", "proxyId": None, "proxyName": "强制直连"}
            break

        return {"proxyMode": "inherit", "proxyId": None, "proxyName": None}

    async def build_default_schedule_proposal(self, *, verified: bool = True) -> dict[str, Any]:
        presets: list[dict[str, Any]] = []
        async with self._http_client(timeout=4.0, trust_env=False) as client:
            for item in DEFAULT_SCHEDULE_PRESETS:
                presets.append(await self._preview_schedule_draft(client, item, strict=False))
        proxy_info = await self._resolve_schedule_proxy()
        title = "试跑已通过，是否设置计划任务？" if verified else "流程编排已完成，是否设置计划任务？"
        description = (
            "流程已完成真机试跑与数据验收。您可以点选常用周期一键创建计划任务，也可自定义时段或直接在对话中告诉我运行时间。"
            if verified
            else "流程节点已搭建完成。您可以点选常用周期一键创建计划任务，也可自定义时段或直接在对话中告诉我运行时间。"
        )
        return {
            "type": "schedule_action",
            "payload": {
                "action": "proposed",
                "ruleId": self.graph.workflow.id,
                "ruleName": self.graph.workflow.name,
                "title": title,
                "description": description,
                "proxyMode": proxy_info["proxyMode"],
                "proxyId": proxy_info["proxyId"],
                "proxyName": proxy_info["proxyName"],
                "suggested": None,
                "presets": presets,
            },
        }

    async def _tool_create_schedule(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        mode = str(args.get("mode") or "").strip()
        config = args.get("config") if isinstance(args.get("config"), dict) else {}
        proxy_info = await self._resolve_schedule_proxy(args)
        body = {
            "name": str(args["name"]).strip() if args.get("name") else None,
            "ruleId": self.graph.workflow.id,
            "workflow": self.graph.snapshot_dict(),
            "enabled": True,
            "mode": mode,
            "config": config,
            "timezone": str(args.get("timezone") or "local"),
            "overlapPolicy": str(args.get("overlapPolicy") or "skip"),
            "misfirePolicy": str(args.get("misfirePolicy") or "skip"),
            "proxyMode": proxy_info["proxyMode"],
            "proxyId": proxy_info["proxyId"],
            "createdBy": "agent",
        }
        async with self._http_client(timeout=10.0, trust_env=False) as client:
            try:
                resp = await client.post(f"{self.actuator_url}/desktop/schedules", json=body)
            except httpx.HTTPError as exc:
                return {"ok": False, "error": f"连接计划任务服务失败：{exc}"}, [], None
        if not resp.is_success:
            try:
                detail = resp.json().get("detail")
            except Exception:
                detail = resp.text
            return {"ok": False, "error": str(detail or f"创建计划任务失败（HTTP {resp.status_code}）。")}, [], None

        data = resp.json()
        next_runs = data.get("previewRuns") or ([data["nextRunAt"]] if data.get("nextRunAt") else [])
        extra = {
            "type": "schedule_action",
            "payload": {
                "action": "created",
                "ruleId": data["ruleId"],
                "ruleName": data.get("ruleName") or self.graph.workflow.name,
                "schedule": data,
                "summary": data.get("summary") or "",
                "nextRuns": next_runs,
                "proxyMode": data.get("proxyMode", proxy_info["proxyMode"]),
                "proxyId": data.get("proxyId", proxy_info["proxyId"]),
                "proxyName": data.get("proxyName") or proxy_info["proxyName"],
                "reason": str(args.get("reason") or ""),
            },
        }
        return {
            "ok": True,
            "scheduleId": data["id"],
            "name": data["name"],
            "summary": data.get("summary"),
            "nextRunAt": data.get("nextRunAt"),
            "previewRuns": next_runs,
            "overlapPolicy": data.get("overlapPolicy", "skip"),
            "proxyMode": data.get("proxyMode", proxy_info["proxyMode"]),
            "proxyId": data.get("proxyId", proxy_info["proxyId"]),
            "proxyName": data.get("proxyName") or proxy_info["proxyName"],
            "instruction": "已成功创建并启用计划任务。请在回复中简要说明计划名称、执行周期与下一次触发时间。",
        }, [], extra

    async def _tool_propose_schedule(
        self,
        args: dict[str, Any],
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any] | None]:
        raw_suggested = args.get("suggested") if isinstance(args.get("suggested"), dict) else None
        raw_presets = args.get("presets") if isinstance(args.get("presets"), list) and args.get("presets") else DEFAULT_SCHEDULE_PRESETS
        suggested = None
        presets: list[dict[str, Any]] = []
        proxy_info = await self._resolve_schedule_proxy(args)
        async with self._http_client(timeout=5.0, trust_env=False) as client:
            if raw_suggested and raw_suggested.get("mode"):
                suggested = await self._preview_schedule_draft(client, raw_suggested, strict=True)
            for item in raw_presets[:4]:
                if isinstance(item, dict) and item.get("mode"):
                    presets.append(await self._preview_schedule_draft(client, item, strict=False))
        payload = {
            "action": "proposed",
            "ruleId": self.graph.workflow.id,
            "ruleName": self.graph.workflow.name,
            "title": str(args.get("title") or "是否需要设置计划任务？").strip(),
            "description": str(args.get("description") or "可在下方选择运行频率一键创建，或直接告诉我你希望的定时规则。").strip(),
            "proxyMode": proxy_info["proxyMode"],
            "proxyId": proxy_info["proxyId"],
            "proxyName": proxy_info["proxyName"],
            "suggested": suggested,
            "presets": presets,
        }
        return {
            "ok": True,
            "proposed": True,
            "proxyMode": proxy_info["proxyMode"],
            "proxyName": proxy_info["proxyName"],
            "instruction": "已向用户展示可确认的计划任务卡片。请简短询问是否需要定时下发，提示可在卡片中确认或直接回复期望的运行时间。",
        }, [], {"type": "schedule_action", "payload": payload}
