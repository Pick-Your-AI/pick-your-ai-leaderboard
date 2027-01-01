export const MAX_REPOSITORIES_PER_INSTALLATION = 1000;

export function assertInstallationScope(scope: ReadonlyMap<number, ReadonlySet<number>>): void {
  for (const repositoryIds of scope.values()) {
    if (repositoryIds.size > MAX_REPOSITORIES_PER_INSTALLATION) {
      throw new Error("Invalid scope");
    }
  }
}

export function scopeFromEnvironment(raw: string | undefined): Map<number, Set<number>> {
  if (!raw) throw new Error("Missing scope");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Invalid scope");
  const scope = new Map<number, Set<number>>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid scope");
    const { installationId, repositoryIds } = entry as Record<string, unknown>;
    if (
      typeof installationId !== "number" ||
      !Number.isSafeInteger(installationId) ||
      installationId < 1 ||
      !Array.isArray(repositoryIds) ||
      repositoryIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
      scope.has(installationId)
    ) {
      throw new Error("Invalid scope");
    }
    const ids = new Set(repositoryIds as number[]);
    if (ids.size > MAX_REPOSITORIES_PER_INSTALLATION) throw new Error("Invalid scope");
    scope.set(installationId, ids);
  }
  assertInstallationScope(scope);
  return scope;
}
