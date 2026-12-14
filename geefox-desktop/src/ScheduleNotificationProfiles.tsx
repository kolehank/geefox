import { useEffect, useRef, useState } from "react";
import { Input, InputNumber, Modal, Switch } from "@arco-design/web-react";
import { Bell, CheckCircle2, CircleAlert, Loader2, Pencil, Plus, Send, Trash2 } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { StudioSelect } from "@/components/ui/StudioSelect";
import { deleteConfigProfile, findPackageForTarget, refreshNodeCatalog, saveConfigProfile, useNodeCatalog } from "@/engine/nodePackages";
import { useI18n } from "@/i18n";
import type { ConfigFieldSpec, ConfigProfileDetail } from "@/protocol/types";
import type { DesktopScheduleRecord } from "./scheduleTypes";

const target = "net.notify";
type FieldValue = string | number | boolean;
type ProfileDraft = { profile?: ConfigProfileDetail; name: string; values: Record<string, FieldValue>; clearSecrets: string[] };
type TestDelivery = { profileId?: string; status: "sending" | "sent" | "failed"; detail?: string };

export function ScheduleNotificationProfiles({ schedules, onClose }: {
  schedules: DesktopScheduleRecord[];
  onClose: () => void;
}) {
  const { t, translateRuntimeMessage } = useI18n();
  const catalog = useNodeCatalog();
  const config = findPackageForTarget(catalog?.packages, target)?.nodeConfigs[target];
  const fields = config?.configSchema?.fields ?? [];
  const profiles = config?.profiles ?? [];
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [deleting, setDeleting] = useState<ConfigProfileDetail | null>(null);
  const [writing, setWriting] = useState(false);
  const [testDelivery, setTestDelivery] = useState<TestDelivery | null>(null);
  const testInFlight = useRef(false);
  const busy = writing || testDelivery?.status === "sending";
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void refreshNodeCatalog(controller.signal).catch((err) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [loadAttempt]);

  function edit(profile?: ConfigProfileDetail) {
    const defaults = Object.fromEntries(fields.map(field => [field.key, field.default ?? ""]));
    setDraft({ profile, name: profile?.name ?? "", values: { ...defaults, ...profile?.values }, clearSecrets: [] });
    setError("");
    setTestDelivery(null);
  }
  function back() {
    setDraft(null);
    setDeleting(null);
    setError("");
    setTestDelivery(null);
  }
  function setValue(field: ConfigFieldSpec, value: FieldValue) {
    setDraft(current => current && ({
      ...current, values: { ...current.values, [field.key]: value },
      clearSecrets: current.clearSecrets.filter(key => key !== field.key),
    }));
    setError("");
    setTestDelivery(null);
  }
  function keptSecret(field: ConfigFieldSpec) {
    return draft?.profile?.configuredSecrets.includes(field.key) && !draft.clearSecrets.includes(field.key);
  }
  const visibleFields = draft ? fields.filter(field => Object.entries(field.showWhen ?? {}).every(
    ([key, choices]) => choices.includes(String(draft.values[key])),
  )) : [];

  function draftConfigError() {
    if (!draft) return "";
    const missing = visibleFields.find(field => field.required && !String(draft.values[field.key] ?? "").trim() && !keptSecret(field));
    if (missing) return t("请填写{field}。", { field: t(missing.label) });
    if (visibleFields.some(field => field.key === "webhookUrl") && draft.values.webhookUrl) {
      if (!URL.canParse(String(draft.values.webhookUrl)) || !/^https?:\/\//i.test(String(draft.values.webhookUrl).trim())) {
        return t("Webhook URL 必须以 http:// 或 https:// 开头。");
      }
    }
    if (draft.profile && !profiles.some(profile => profile.id === draft.profile?.id)) {
      return t("此配置已移除，请返回后新建配置。");
    }
    return "";
  }
  async function save() {
    if (!draft || busy) return;
    const problem = draft.name.trim() ? draftConfigError() : t("请填写配置名称。");
    if (problem) { setError(problem); return; }
    setWriting(true);
    try {
      await saveConfigProfile(target, draft.profile?.id ?? "new", {
        name: draft.name.trim(), values: draft.values, isDefault: draft.profile?.isDefault ?? false,
        clearSecrets: draft.clearSecrets,
      });
      back();
    } catch (err) { setError(err instanceof Error ? err.message : t("保存失败")); }
    finally { setWriting(false); }
  }
  async function remove() {
    if (!deleting || busy) return;
    setWriting(true);
    try {
      await deleteConfigProfile(target, deleting.id);
      back();
    } catch (err) { setError(err instanceof Error ? err.message : t("删除失败")); }
    finally { setWriting(false); }
  }
  async function sendTest(profileId?: string) {
    if (busy || testInFlight.current) return;
    setError("");
    const problem = draftConfigError();
    if (problem) {
      setTestDelivery({ profileId, status: "failed", detail: problem });
      return;
    }
    testInFlight.current = true;
    setTestDelivery({ profileId, status: "sending" });
    try {
      const response = await fetch("/api/actuator/desktop/notification-profiles/test-send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft ? { profileId, values: draft.values, clearSecrets: draft.clearSecrets } : { profileId }),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) {
        setTestDelivery({ profileId, status: "sent" });
      } else {
        setTestDelivery({ profileId, status: "failed", detail: typeof result?.detail === "string" ? result.detail : undefined });
      }
    } catch (err) {
      setTestDelivery({ profileId, status: "failed", detail: err instanceof Error ? err.message : undefined });
    } finally {
      testInFlight.current = false;
    }
  }
  function testButton(profile?: ConfigProfileDetail) {
    const sending = testDelivery?.status === "sending" && profile?.id === testDelivery.profileId;
    return <StudioButton className="studio-button shrink-0" disabled={busy || (!draft && !profile?.valid)}
      aria-label={profile && !draft ? t("向「{name}」发送测试通知", { name: profile.name }) : undefined}
      onClick={() => void sendTest(profile?.id)}>
      {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
      {sending ? t("发送中…") : t("发送测试通知")}
    </StudioButton>;
  }
  function testFeedback(profileId?: string) {
    if (!testDelivery || testDelivery.profileId !== profileId || testDelivery.status === "sending") return null;
    const sent = testDelivery.status === "sent";
    return <div className="desktop-notify-test-feedback" data-sent={sent} role={sent ? "status" : "alert"}>
      {sent ? <CheckCircle2 size={14} /> : <CircleAlert size={14} />}
      <span>{sent ? t("测试通知已发送。") : testDelivery.detail
        ? t("测试通知发送失败：{detail}", { detail: translateRuntimeMessage(testDelivery.detail) }) : t("测试通知发送失败。")}</span>
    </div>;
  }
  if (deleting) {
    const usedCount = schedules.filter(schedule => schedule.failureNotifyProfileIds?.includes(deleting.id)).length;
    return <Modal key="delete" visible title={t("删除通知配置")} className="workbench-modal workflow-delete-dialog"
      onCancel={() => { if (!busy) back(); }} focusLock autoFocus
      footer={<div className="workflow-delete-actions">
        <StudioButton className="studio-button" disabled={busy} onClick={back}>{t("取消")}</StudioButton>
        <StudioButton className="studio-button workflow-delete-confirm" disabled={busy} onClick={() => void remove()}>
          {writing ? t("删除中…") : t("删除通知配置")}
        </StudioButton>
      </div>}>
      <p className="break-words">{usedCount > 0
        ? t("确认删除「{name}」？有 {count} 个计划任务使用此配置，删除后需重新选择通知配置。", { name: deleting.name, count: usedCount })
        : t("确认删除「{name}」？", { name: deleting.name })}</p>
      {error && <p role="alert" className="break-words text-[var(--danger)]">{translateRuntimeMessage(error)}</p>}
    </Modal>;
  }
  const providers = fields.find(field => field.key === "provider")?.options ?? [];
  return (
    <Modal visible alignCenter focusLock className="workbench-modal desktop-notify-modal"
      getChildrenPopupContainer={() => document.body}
      title={draft ? (draft.profile ? t("编辑通知配置") : t("新建通知配置")) : t("通知配置")}
      onCancel={() => { if (!busy) onClose(); }} maskClosable={!draft}
      footer={<>
        {draft && testFeedback(draft.profile?.id)}
        <div className="workflow-delete-actions">
          {draft ? <>
            {testButton(draft.profile)}
            <StudioButton className="studio-button" disabled={busy} onClick={back}>{t("取消")}</StudioButton>
            <StudioButton className="studio-button primary-button" disabled={busy} onClick={() => void save()}>{t("保存")}</StudioButton>
          </> : <StudioButton className="studio-button primary-button" disabled={busy} onClick={onClose}>{t("完成")}</StudioButton>}
        </div></>}>
      <div className="desktop-schedule-form">
        {draft ? <>
          <div className="desktop-schedule-field">
            <label htmlFor="notify-profile-name">{t("配置名称")} *</label>
            <Input id="notify-profile-name" autoFocus maxLength={120} value={draft.name} disabled={busy}
              onChange={name => { setDraft({ ...draft, name }); setError(""); }} />
          </div>
          {visibleFields.map(field => {
            const id = "schedule-notify-" + field.key;
            const value = draft.values[field.key];
            return <div key={field.key} className={field.kind === "boolean" ? "desktop-schedule-toggle-row" : "desktop-schedule-field"}>
              <label htmlFor={id}>{t(field.label)}{field.required && " *"}</label>
              {field.kind === "select" ? <StudioSelect id={id} aria-label={t(field.label)} value={String(value)} disabled={busy}
                options={field.options?.map(option => ({ value: option.value, label: t(option.label) }))}
                onChange={value => setValue(field, value)} />
              : field.kind === "boolean" ? <Switch id={id} aria-label={t(field.label)} checked={Boolean(value)} disabled={busy}
                onChange={value => setValue(field, value)} />
              : field.kind === "number" ? <InputNumber id={id} min={1} max={65535} precision={0} disabled={busy}
                value={value === "" ? undefined : Number(value)} onChange={value => setValue(field, value ?? "")} />
              : <Input id={id} type={field.kind === "secret" ? "password" : "text"} disabled={busy}
                value={String(value ?? "")} autoComplete="off"
                placeholder={keptSecret(field) ? t("已保存，留空保留原值") : field.placeholder}
                onChange={value => setValue(field, value)} />}
              {field.kind === "secret" && !field.required && keptSecret(field) &&
                <button type="button" className="nm-clear-secret justify-self-start" disabled={busy}
                  onClick={() => {
                    setDraft({ ...draft, values: { ...draft.values, [field.key]: "" }, clearSecrets: [...draft.clearSecrets, field.key] });
                    setTestDelivery(null);
                    setError("");
                  }}>
                  {t("清除已存密钥")}
                </button>}
            </div>;
          })}
        </> : <>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--muted)]">{t("保存通知配置后，可在多个计划任务中使用。")}</span>
            <StudioButton className="studio-button shrink-0" disabled={busy || !config?.configSchema} onClick={() => edit()}>
              <Plus size={14} />{t("新建配置")}
            </StudioButton>
          </div>
          {profiles.map(profile => <div key={profile.id} className="desktop-notify-profile">
            <Bell size={15} aria-hidden="true" className="text-[var(--muted)]" />
            <div className="min-w-0 flex-1">
              <strong className="block truncate">{profile.valid ? profile.name : t("{name}（配置不完整）", { name: profile.name })}</strong>
              <span className="text-[var(--muted)]">{t(providers.find(p => p.value === profile.values.provider)?.label ?? String(profile.values.provider ?? ""))}</span>
            </div>
            {testButton(profile)}
            <StudioButton className="studio-icon-button" disabled={busy} aria-label={t("编辑 {name}", { name: profile.name })} onClick={() => edit(profile)}>
              <Pencil size={14} />
            </StudioButton>
            <StudioButton className="studio-icon-button desktop-action-danger" disabled={busy} aria-label={t("删除 {name}", { name: profile.name })}
              onClick={() => { setDeleting(profile); setError(""); }}><Trash2 size={14} /></StudioButton>
            {testFeedback(profile.id)}
          </div>)}
          {!profiles.length && !error && <p className="desktop-notify-empty">{config ? t("暂无通知配置") : t("正在加载通知配置…")}</p>}
        </>}
        {error && <div role="alert" className="text-[var(--danger)]">{translateRuntimeMessage(error)}{" "}
          {!draft && <StudioButton className="studio-button" onClick={() => { setError(""); setLoadAttempt(i => i + 1); }}>{t("重试")}</StudioButton>}
        </div>}
      </div>
    </Modal>
  );
}
