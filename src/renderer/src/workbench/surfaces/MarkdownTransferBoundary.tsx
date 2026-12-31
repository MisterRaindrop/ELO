import { Component, type ReactNode } from "react";

// A failed lazy import or editor mount must never commit the transfer.
export class MarkdownTransferBoundary extends Component<{
  children: ReactNode;
  onFailure(): void;
  fallback?: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed ? this.props.fallback ?? null : this.props.children; }
}
