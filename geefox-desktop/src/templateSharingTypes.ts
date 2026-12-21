import type { GFlowWorkflow } from "@/protocol/types";
import type { TemplateConfigBinding, TemplateProfileParam } from "../template-bindings.mjs";

export type TemplatePublishMode = "pr" | "direct";
export type TemplateRecordPublishMode = "intake" | "pr" | "direct";

export interface TemplateCommunitySource {
  id: string;
  name: string;
  owner: string;
  repo: string;
  branch?: string;
  description?: string;
  homepage?: string;
  isOfficial?: boolean;
  defaultPublishMode: TemplatePublishMode;
  createdAt?: string;
}

export interface TemplateCommunitySourceState {
  activeSourceId: string;
  sources: TemplateCommunitySource[];
}

export interface TemplateCommunityInspection {
  owner: string;
  repo: string;
  defaultBranch: string;
  branch: string;
  isFork: boolean;
  isOfficial: boolean;
  canPush: boolean;
  hasPagesIndex: boolean;
  name: string;
  description: string;
  homepage: string;
  defaultPublishMode: TemplatePublishMode;
}

export interface TemplateCommunitySaveInput {
  id?: string;
  repoInput: string;
  name?: string;
  branch?: string;
  description?: string;
  homepage?: string;
  defaultPublishMode: TemplatePublishMode;
  activate?: boolean;
}

export interface TemplateRepoCapabilities {
  sourceId: string;
  isOfficial: boolean;
  canPush: boolean;
  defaultBranch: string;
}

export const TEMPLATE_CATEGORIES = [
  { value: "web-scraping", label: "网页采集" },
  { value: "browser-automation", label: "浏览器自动化" },
  { value: "data-processing", label: "数据处理" },
  { value: "other", label: "其他" },
] as const;

export function templateCategoryLabel(category: string) {
  return TEMPLATE_CATEGORIES.find(({ value }) => value === category)?.label ?? category;
}

export interface TemplateDraft {
  id: string;
  sourceId?: string;
  title: string;
  description: string;
  category: string;
  usage?: string;
  workflow: GFlowWorkflow;
  profileParams?: TemplateProfileParam[];
  preserveBindings?: Pick<TemplateConfigBinding, "nodeId" | "key">[];
  icon?: string;
  update?: { templateId: string; baseTree: string; cover: "keep" | "replace" | "remove"; keepWorkflow: boolean };
}

export interface TemplateUpdateOption {
  id: string;
  title: string;
  version: string;
}

export interface TemplateUpdateTarget extends TemplateUpdateOption {
  description: string;
  category: string;
  usage: string;
  cover?: string;
  workflow: GFlowWorkflow;
  nextVersion: string;
  baseTree: string;
}

export interface TemplatePreview {
  id: string;
  title: string;
  description: string;
  bindings: TemplateConfigBinding[];
}

export interface GitHubAccount {
  login: string;
  id?: number;
}

export interface TemplateSubmission {
  state: "queued" | "reserved" | "pending" | "published" | "closed";
  existing: boolean;
  url: string;
  prNumber?: number;
  code?: string;
  publishMode?: TemplateRecordPublishMode;
  commitSha?: string;
}

export interface TemplateShareFailure {
  error: string;
  httpStatus?: number;
  operation?: string;
  requestId?: string;
  prNumber?: number;
}

export interface TemplateShareRecord {
  id: string;
  title: string;
  submittedAt: string;
  status: "reviewing" | "duplicate" | "published" | "closed" | "failed";
  url?: string;
  prNumber?: number;
  ownPrNumber?: number;
  issueNumber?: number;
  operation?: "update";
  templateId?: string;
  code?: string;
  publishMode?: TemplateRecordPublishMode;
  commitSha?: string;
}

export interface TemplateShareHistory {
  account: GitHubAccount | null;
  records: TemplateShareRecord[];
  sourceId?: string;
}

type Result<T> = Promise<T | TemplateShareFailure>;

export interface TemplateSourcesBridge {
  list(): Result<TemplateCommunitySourceState>;
  setActive(sourceId: string): Result<TemplateCommunitySourceState>;
  save(input: TemplateCommunitySaveInput): Result<TemplateCommunitySourceState & { source: TemplateCommunitySource }>;
  remove(sourceId: string): Result<TemplateCommunitySourceState>;
  inspect(repoInput: string, branch?: string): Result<TemplateCommunityInspection>;
}

export interface TemplateSharingBridge {
  status(): Result<{ configured: boolean; account: GitHubAccount | null }>;
  history(sourceId?: string): Result<TemplateShareHistory>;
  refreshHistory(sourceId?: string): Result<TemplateShareHistory>;
  updateTargets(workflow?: GFlowWorkflow, sourceId?: string): Result<{ templates: TemplateUpdateOption[]; suggestedId?: string }>;
  loadUpdate(templateId: string, sourceId?: string): Result<TemplateUpdateTarget>;
  repoCapabilities(sourceId?: string): Result<TemplateRepoCapabilities>;
  authorize(zh: boolean): Result<{ account: GitHubAccount }>;
  cancelAuthorization(): Result<Record<string, never>>;
  disconnect(): Result<Record<string, never>>;
  prepare(draft: TemplateDraft): Result<TemplatePreview>;
  submit(id: string, login: string, options?: { sourceId?: string; publishMode?: TemplatePublishMode }): Result<TemplateSubmission>;
  discard(id: string): Result<Record<string, never>>;
}
