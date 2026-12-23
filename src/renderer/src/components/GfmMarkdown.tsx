import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const plugins = [remarkGfm];

export default function GfmMarkdown({ children }: { children: string }): React.JSX.Element {
  return <ReactMarkdown remarkPlugins={plugins}>{children}</ReactMarkdown>;
}
