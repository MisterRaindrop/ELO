import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { PROFILE_AVATAR_COLORS, resolveProfileDisplayName, type DisplaySettings } from "../display-settings";
import { computeInitials } from "../shell/AccountMenuPopover";
import "./profile-settings.css";

export interface ProfileSettingsPageProps {
  language: Language;
  value: DisplaySettings;
  onChange(next: DisplaySettings): void;
  onOpenProviderAccounts?(): void;
}

const avatarSize = 160;
const avatarErrors = {
  type: { "zh-CN": "请选择 PNG、JPEG、WebP 或 GIF 图片。", en: "Choose a PNG, JPEG, WebP, or GIF image." },
  size: { "zh-CN": "请选择不超过 5 MB 的图片。", en: "Choose an image of 5 MB or less." },
  read: { "zh-CN": "无法读取图片，请重试或选择其他图片。", en: "Could not read the image. Try again or choose another image." },
  storage: { "zh-CN": "头像仍然过大，请先缩小图片再上传。", en: "This avatar is too large to save. Resize the image and try again." },
};
type AvatarError = keyof typeof avatarErrors;

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(reader.error);
    reader.onload = () => {
      if (typeof reader.result === "string" && reader.result) resolve(reader.result);
      else reject(new Error("Missing image data"));
    };
    reader.readAsDataURL(file);
  });
}

async function cropAvatar(source: string): Promise<string> {
  const image = new Image();
  image.src = source;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = avatarSize;
  const context = canvas.getContext("2d");
  if (!context) return source;

  const { naturalWidth: width, naturalHeight: height } = image;
  const side = Math.min(width, height);
  context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, avatarSize, avatarSize);
  for (const mime of ["image/webp", "image/jpeg"]) {
    try {
      const encoded = canvas.toDataURL(mime, 0.88);
      if (encoded.startsWith(`data:${mime};base64,`)) return encoded;
    } catch {
      // An unsupported encoder can throw or silently return PNG.
    }
  }
  return source;
}

async function prepareAvatar(file: File): Promise<{ url: string } | { error: AvatarError }> {
  if (!/^image\/(?:png|jpeg|webp|gif)$/u.test(file.type)) return { error: "type" };
  if (file.size > 5 * 1024 * 1024) return { error: "size" };
  if (!file.size) return { error: "read" };

  const source = await readDataUrl(file).catch(() => null);
  if (!source) return { error: "read" };
  const url = await cropAvatar(source).catch(() => source);
  // Keep the fallback within the persisted DisplaySettings limit.
  return url.length <= 350_000 ? { url } : { error: "storage" };
}

export function ProfileSettingsPage(props: ProfileSettingsPageProps): React.JSX.Element {
  const { language, value, onChange, onOpenProviderAccounts } = props;
  const zh = language === "zh-CN";
  const nameInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<AvatarError | null>(null);
  const resolvedName = resolveProfileDisplayName(value.profileDisplayName, language);
  const activeColor = value.profileAvatarColor || PROFILE_AVATAR_COLORS[0].hex;
  const activeIndex = PROFILE_AVATAR_COLORS.findIndex((swatch) => swatch.hex === activeColor);
  const uploadLabel = zh ? "上传头像" : "Upload avatar";
  const colorLabel = zh ? "头像底色" : "Avatar color";

  // A slow decode must preserve edits made since selection and yield to a newer upload or removal.
  const latest = useRef(props);
  const uploadId = useRef(0);
  useLayoutEffect(() => { latest.current = props; });

  const uploadAvatar = async (input: HTMLInputElement): Promise<void> => {
    const file = input.files?.[0];
    if (!file) return;
    input.value = "";
    const id = ++uploadId.current;
    setError(null);
    const result = await prepareAvatar(file);
    if (id !== uploadId.current || fileInputRef.current !== input) return;
    if ("error" in result) setError(result.error);
    else latest.current.onChange({ ...latest.current.value, profileAvatarDataUrl: result.url });
  };

  const removeAvatar = (): void => {
    uploadId.current++;
    setError(null);
    onChange({ ...value, profileAvatarDataUrl: "" });
  };

  const openPicker = (): void => fileInputRef.current?.click();

  return (
    <div className="profile-settings">
      <section className="profile-settings__card">
        <input
          hidden
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(event) => void uploadAvatar(event.currentTarget)}
        />
        <div className="profile-settings__hero">
          <button
            type="button"
            className="profile-settings__avatar-btn"
            aria-label={uploadLabel}
            style={value.profileAvatarDataUrl ? undefined : { background: activeColor }}
            onClick={openPicker}
          >
            {value.profileAvatarDataUrl
              ? <img className="profile-settings__avatar-img" src={value.profileAvatarDataUrl} alt="" />
              : computeInitials(resolvedName)}
            <span className="profile-settings__avatar-overlay">{zh ? "更换" : "Edit"}</span>
          </button>
          <div className="profile-settings__identity">
            <div className="profile-settings__name">{resolvedName}</div>
            <span className="profile-settings__badge">{zh ? "本机资料 · 无需注册" : "Local profile · No sign-in required"}</span>
          </div>
          <div className="profile-settings__actions">
            <button type="button" className="profile-settings__btn" onClick={openPicker}>{uploadLabel}</button>
            {value.profileAvatarDataUrl && (
              <button type="button" className="profile-settings__btn profile-settings__btn--danger" onClick={removeAvatar}>
                {zh ? "移除头像" : "Remove avatar"}
              </button>
            )}
          </div>
        </div>
        {error && <p className="profile-settings__error" role="alert">{avatarErrors[error][language]}</p>}
      </section>

      <section className="profile-settings__card">
        <div className="profile-settings__field">
          <label htmlFor={nameInputId} className="profile-settings__label">{zh ? "用户名" : "Display name"}</label>
          <div className="profile-settings__input-row">
            <input
              id={nameInputId}
              className="profile-settings__input"
              type="text"
              maxLength={64}
              value={value.profileDisplayName}
              placeholder={zh ? "输入想显示的用户名（留空显示“本地用户”）" : "Enter any display name (leave blank for “Local user”)"}
              onChange={(event) => onChange({ ...value, profileDisplayName: event.target.value })}
            />
            {value.profileDisplayName.trim() && (
              <button type="button" className="profile-settings__btn" onClick={() => onChange({ ...value, profileDisplayName: "" })}>
                {zh ? "恢复默认" : "Reset"}
              </button>
            )}
          </div>
          <p className="profile-settings__hint">
            {zh ? "显示在左下角与账户菜单中，可随时自定义。" : "Shown in the sidebar footer and account menu. Customize it anytime."}
          </p>
        </div>
      </section>

      <section className="profile-settings__card">
        <div className="profile-settings__field">
          <div className="profile-settings__label">{colorLabel}</div>
          <p className="profile-settings__hint">
            {zh ? "未上传图片头像时使用的首字母圆标颜色。" : "Background color for the monogram avatar when no image is uploaded."}
          </p>
        </div>
        <div className="profile-settings__swatches" role="radiogroup" aria-label={colorLabel}>
          {PROFILE_AVATAR_COLORS.map((swatch, index) => {
            const label = zh ? swatch.labelZh : swatch.labelEn;
            const active = activeColor === swatch.hex;
            return (
              <button
                key={swatch.hex}
                type="button"
                role="radio"
                className={`profile-settings__swatch${active ? " profile-settings__swatch--active" : ""}`}
                aria-checked={active}
                aria-label={label}
                title={label}
                tabIndex={index === Math.max(0, activeIndex) ? 0 : -1}
                style={{ backgroundColor: swatch.hex }}
                onClick={() => onChange({ ...value, profileAvatarColor: swatch.hex })}
                onKeyDown={(event) => {
                  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
                  if (!step) return;
                  event.preventDefault();
                  const buttons = event.currentTarget.parentElement?.querySelectorAll("button");
                  if (!buttons?.length) return;
                  const next = buttons[(index + step + buttons.length) % buttons.length];
                  next.focus();
                  next.click();
                }}
              >
                {active && "✓"}
              </button>
            );
          })}
        </div>
      </section>

      <section className="profile-settings__card">
        <div className="profile-settings__footer-row">
          <div className="profile-settings__field" style={{ flex: "1 1 300px" }}>
            <div className="profile-settings__label">{zh ? "账户与同步" : "Account & sync"}</div>
            <p className="profile-settings__hint">
              {zh
                ? "当前为本机离线资料，未来支持云端账户注册登录后可跨设备同步。AI 模型登录可在「AI 提供商账户」中管理。"
                : "Stored locally on this device with no sign-in required. Cloud account sync will connect here in the future; manage AI provider logins under AI provider accounts."}
            </p>
          </div>
          {onOpenProviderAccounts && (
            <button type="button" className="profile-settings__btn" onClick={onOpenProviderAccounts}>
              {zh ? "管理 AI 提供商账户" : "Manage AI provider accounts"}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
