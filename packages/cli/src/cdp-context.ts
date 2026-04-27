/** Per-daemon / per-run flags for raw CDP command layer */
let remoteBrowser = false;

export function setBrowseCliContext(opts: { isRemote: boolean }): void {
  remoteBrowser = opts.isRemote;
}

export function isRemoteBrowser(): boolean {
  return remoteBrowser;
}
