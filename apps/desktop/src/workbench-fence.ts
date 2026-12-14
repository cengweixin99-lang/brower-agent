export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Local-process proof, not a heartbeat lease. A frozen owner is still alive and
// cannot be replaced. On another host this requires an external fencing service.
export class GatewayFence {
  owner: { id: string; pid: number } | null = null;
  attach(id: string, pid: number) {
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(pid) || pid <= 0 || !alive(pid))
      throw new Error("Invalid gateway identity");
    if (this.owner && this.owner.id !== id && alive(this.owner.pid))
      throw new Error("Previous gateway has not exited");
    this.owner = { id, pid };
  }
  check(id: string | string[] | undefined) {
    if (!this.owner || id !== this.owner.id || !alive(this.owner.pid)) throw new Error("Stale gateway");
  }
}
