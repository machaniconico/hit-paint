import { Component, Suspense, type ReactNode } from 'react';

/**
 * React.lazy 用の境界。チャンク取得に失敗(再デプロイ後の 404 など)しても
 * その部品だけを差し替え、App ごと unmount して未保存の絵に触れなくなるのを防ぐ。
 */
export class LazyPart extends Component<{ fallback?: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <div className="load-error" role="alert">読込に失敗しました。作品を保存して再読込してください。</div>;
    }
    return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
  }
}
