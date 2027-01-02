import type { MarkdownPopoutTransfer } from "../../../shared/markdown-popout";
import type { MarkdownTransfer } from "./document-controller";

export function toWindowTransfer({ outlineOpen, scrollLine, scrollTop = 0, ...text }: MarkdownTransfer): MarkdownPopoutTransfer {
  return { ...text, outlineVisible: outlineOpen, topSourceLine: scrollLine, scrollTop };
}

export function fromWindowTransfer({ outlineVisible, topSourceLine, ...text }: MarkdownPopoutTransfer): MarkdownTransfer {
  return { ...text, outlineOpen: outlineVisible, scrollLine: topSourceLine };
}
