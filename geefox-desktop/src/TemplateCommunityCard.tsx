import { useLayoutEffect, useRef, useState } from "react";
import { Download, Waypoints } from "lucide-react";
import { useI18n } from "@/i18n";
import { DesktopRuleThumbnail } from "./DesktopRuleThumbnail";
import type { GFlowWorkflow } from "@/protocol/types";
import "./templateCover.css";

export function TemplateCoverImage({ src, lazy, onError }: { src: string; lazy?: boolean; onError: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  const [loadedSrc, setLoadedSrc] = useState("");
  const loaded = loadedSrc === src;
  useLayoutEffect(() => {
    setLoadedSrc(image.current?.complete && image.current.naturalWidth > 0 ? src : "");
  }, [src]);

  return <span className="desktop-template-image-frame" data-template-media-loading={!loaded || undefined} aria-hidden="true">
    <img key={src} className="desktop-template-cover-image" ref={image} src={src} alt="" loading={lazy ? "lazy" : "eager"}
      decoding="async" referrerPolicy="no-referrer" onLoad={() => setLoadedSrc(src)} onError={onError} />
  </span>;
}

export function TemplateCommunityCard({ title, description, category, author, icon, workflow, loadingWorkflow, publishedAt, downloadCount, onOpen, onIconError }: {
  title: string;
  description: string;
  category: string;
  author?: string;
  icon?: string;
  workflow?: GFlowWorkflow;
  loadingWorkflow?: boolean;
  publishedAt?: string;
  downloadCount?: number;
  onOpen?: () => void;
  onIconError?: () => void;
}) {
  const { t, formatDate, locale } = useI18n();
  const [failedIcon, setFailedIcon] = useState<string>();
  const cover = icon !== failedIcon ? icon : undefined;

  return (
    <article className="desktop-rule-card desktop-template-card">
      <div className="desktop-rule-preview desktop-template-card-cover" data-image={cover ? true : undefined}
        data-template-media-loading={!cover && loadingWorkflow || undefined}>
        {cover
          ? <TemplateCoverImage src={cover} lazy onError={() => { setFailedIcon(cover); onIconError?.(); }} />
          : workflow ? <DesktopRuleThumbnail workflow={workflow} /> : <Waypoints className="desktop-template-card-placeholder" size={27} aria-hidden="true" />}
      </div>
      {onOpen && <button type="button" className="desktop-template-card-link" onClick={onOpen} aria-label={title} />}
      <div className="desktop-rule-body desktop-template-card-body">
        <h3 className="desktop-rule-title" title={title}>{title}</h3>
        <p className="desktop-template-card-description" title={description}>{description}</p>
        <div className="desktop-rule-meta desktop-template-card-meta">
          <span className="desktop-template-card-category">{category}</span>
          {author && <span className="desktop-template-card-author" title={`@${author}`}>@{author}</span>}
        </div>
        {(publishedAt || downloadCount !== undefined) && <div className="desktop-template-card-stats">
          {publishedAt && <time dateTime={publishedAt}>{formatDate(publishedAt)}</time>}
          {downloadCount !== undefined && <span>
            <Download size={12} aria-hidden="true" />{t("下载 {count} 次", { count: downloadCount.toLocaleString(locale) })}
          </span>}
        </div>}
      </div>
    </article>
  );
}
