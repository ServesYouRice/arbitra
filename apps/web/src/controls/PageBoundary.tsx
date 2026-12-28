import { Component, type ReactNode } from "react";

interface Props { readonly address: string; readonly children: ReactNode }
interface State { readonly address: string; readonly failed: boolean }

/** A failed lazy import stays rejected until the document reloads. Keep navigation outside. */
export class PageBoundary extends Component<Props, State> {
  override state: State = { address: this.props.address, failed: false };

  static getDerivedStateFromProps(props: Props, state: State): State | null {
    return props.address === state.address ? null : { address: props.address, failed: false };
  }

  static getDerivedStateFromError(): Pick<State, "failed"> {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <div className="state" data-state="degraded" role="alert">
      <p>We could not load this page. Reload it or choose another page above.</p>
      <button type="button" onClick={() => window.location.reload()}>Reload page</button>
    </div>;
  }
}
