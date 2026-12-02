// Starts a model CLI in its own process group. `closed` settles once the process and
// its pipes are gone; `stop` kills the whole group, since a CLI launcher can leave
// descendants behind. Only a short stderr tail is kept, for the C diagnostic log.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";

export type Spawned = ReturnType<typeof spawnGroup>;

export function spawnGroup(command:string, args:string[], options:{cwd?: string; env: NodeJS.ProcessEnv}) {
  const env = options.env;
  const child = spawn(command,args,{cwd:options.cwd,env,detached:process.platform!=="win32",windowsHide:true,
    stdio:["pipe","pipe","pipe"]});
  // Keep only a short stderr tail for the C diagnostic log.
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data",(data:string)=>{stderr=(stderr+data).slice(-4096);});
  const closed = new Promise<number>((resolve,reject)=>{
    child.once("error",reject);
    child.once("close",code=>resolve(code ?? -1));
  });
  const stop = () => {
    if (!child.pid) return;
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      spawn("taskkill",["/pid",String(child.pid),"/t","/f"],{stdio:"ignore",windowsHide:true}).on("error",()=>child.kill());
    } else {
      try { process.kill(-child.pid,"SIGKILL"); } catch { child.kill(); }
    }
  };
  // A CLI launcher can exit while a descendant still owns its pipes.
  if (process.platform !== "win32") child.once("exit",stop);
  child.stdin.on("error",()=>{}); // A short-lived CLI can exit before consuming stdin.
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
  return {child, closed, stop, lines, stderr:()=>stderr.trim()};
}
