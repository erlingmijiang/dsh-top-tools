/**
 * dsh-top-tools 的宿主半。
 *
 * 本插件的全部贡献都在浏览器侧（`exports["./client"]`）：页签栏、工具页容器与注册表
 * 都是客户端 cordis 插件，不需要宿主进程做任何事。
 * 这里保留一个空的 `apply`，让 Loader 有一行可挂的条目，与官方纯前端插件同形。
 */
export function apply() {}
