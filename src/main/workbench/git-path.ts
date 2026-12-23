import { isWindowsAbsolutePathLike } from "../../shared/orca/file-access/cross-platform-path";

export function isAbsoluteGitPath(path: string): boolean {
  return path.startsWith("/") || isWindowsAbsolutePathLike(path);
}

export function isRepositoryRelativeGitPath(root: string, path: string): boolean {
  if (isWindowsAbsolutePathLike(root)) {
    return !/^(?:[a-z]:|[\\/])/iu.test(path) && !path.split(/[\\/]/u).includes("..");
  }
  return !path.startsWith("/") && !path.split("/").includes("..");
}
