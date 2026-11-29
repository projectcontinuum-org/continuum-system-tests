// Where the browser suites keep their temporary workflows, and how a path on this machine maps to the path the
// workbench uses for the same folder. Pure (no I/O), so test/ui.test.js can cover it.
//
// The compose workbench mounts docker/example-workflows/ as its workspace (/home/continuum/workspace). The suites create
// their temporary workspaces under docker/example-workflows/.ui-test-tmp/, so a workbench in Docker sees exactly what the
// tests write. A workbench started on the host (for example `theia start`) sees the same folder under its host path:
// set WORKBENCH_WORKSPACE_ROOT to the absolute path of docker/example-workflows for it.
import path from 'node:path';

export const UI_TMP_DIRNAME = '.ui-test-tmp';
export const HOST_WORKSPACE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../docker/example-workflows');
export const WORKBENCH_WORKSPACE_ROOT = process.env.WORKBENCH_WORKSPACE_ROOT || '/home/continuum/workspace';

/** The folder under which every run creates its own `systest-<runId>-<kind>-*` workspace. */
export const uiTmpRoot = (hostRoot = HOST_WORKSPACE_ROOT) => path.join(hostRoot, UI_TMP_DIRNAME);

/** Path of a host folder inside the shared workspace, as the workbench sees it. */
export function toWorkbenchPath(hostDir, hostRoot = HOST_WORKSPACE_ROOT, workbenchRoot = WORKBENCH_WORKSPACE_ROOT) {
  const relative = path.relative(hostRoot, hostDir);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${hostDir} is outside the shared workspace ${hostRoot}, so the workbench cannot see it`);
  }
  return path.posix.join(workbenchRoot, ...relative.split(path.sep).filter(Boolean));
}
