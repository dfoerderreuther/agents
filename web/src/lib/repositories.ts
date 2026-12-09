import type { RepositoryInfo } from "./api";

export function needsRepositoryExclusion(info: RepositoryInfo): boolean {
  return info.kind === "repository" && (!info.ignored || info.tracked);
}

export function shouldSuggestExclusion(info: RepositoryInfo): boolean {
  return needsRepositoryExclusion(info) && !info.dismissed;
}

export function repositoryBadge(info: RepositoryInfo): string {
  if (info.kind === "submodule") return "Submodule";
  return needsRepositoryExclusion(info) ? "Unprotected Git" : "Git repository";
}
