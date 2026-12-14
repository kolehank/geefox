export type DesktopService = "actuator" | "agent";

export function systemHealthStatus(actuator: boolean | null, agent: boolean | null, runtime: boolean | null) {
  const checks = [actuator, agent, runtime];
  if (checks.every(status => status === false)) return "unavailable";
  if (checks.includes(false)) return "partial";
  return checks.includes(null) ? "pending" : "healthy";
}

export async function serviceOnline(service: DesktopService, signal: AbortSignal) {
  try {
    const response = await fetch(`/api/${service}/health`, { signal, cache: "no-store" });
    return response.ok && (await response.json()).service === `dscrawler-${service}`;
  } catch {
    return false;
  }
}

export function watchServiceHealth(service: DesktopService, report: (online: boolean) => void) {
  const controller = new AbortController();
  let failures = 0;
  let timer: ReturnType<typeof setTimeout>;
  const check = async () => {
    const online = await serviceOnline(service, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
    if (controller.signal.aborted) return;
    failures = online ? 0 : failures + 1;
    if (online || failures >= 2) report(online);
    timer = setTimeout(check, online ? 3500 : 800);
  };
  void check();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
