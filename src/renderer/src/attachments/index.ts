export {
  buildOutgoingAttachments,
  buildOutgoingAttachmentsSync,
  cleanAttachmentError,
  cloudAttachmentRestrictionError,
  dataUrlToChatImage,
  defaultAttachmentClient,
  extractVideoPosterAndDuration,
  fileToInlineImage,
  getPathForDroppedFile,
  makeSmallThumbnailDataUrl,
  needsAsyncOutgoingThumbnails,
  revokeOwnedAttachmentPreview,
  useComposerAttachments,
  type AttachmentClientApi,
  type UseComposerAttachmentsOptions,
  type UseComposerAttachmentsResult,
  type VideoPosterResult,
} from "./attachment-client";
export { AttachmentDropOverlay, type AttachmentDropOverlayProps } from "./AttachmentDropOverlay";
export { AttachmentStrip, type AttachmentStripProps } from "./AttachmentStrip";
export {
  ComposerContextMenu,
  type AttachableSessionsConfig,
  type ComposerContextMenuProps,
} from "./ComposerContextMenu";
export { ComposerSubmenu, type ComposerSubmenuProps } from "./ComposerSubmenu";
export { isInternalAppDrag, isNativeOsFileDrag, truncateFilenamePreservingExt } from "./drop-utils";
export { MessageAttachments, type MessageAttachmentsProps } from "./MessageAttachments";
