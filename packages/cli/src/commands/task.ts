// task: a sandbox for one task, with the repository on a branch of its own

import type { Command } from "commander"

import { print, printJson, ending, warn } from "../output.ts"
import { quote } from "../parse.ts"
import { addTaskOptions, startTask, type TaskOptions } from "../start-task.ts"
import { isSshSetUp } from "./ssh.ts"

function task(name: string, options: TaskOptions & { json?: boolean }) {
  return startTask(name, options, async (started) => {
    const { sandbox, host, folder, branch, startedFrom } = started
    if (options.json)
      return printJson({
        sandboxId: sandbox.id,
        host,
        folder,
        branch,
        startedFrom,
      })
    warn(
      `${folder} is on ${startedFrom ? `the new branch ${branch}, from ${startedFrom}` : `the branch ${branch}`}. The sandbox ${ending(sandbox.info)}.

  ssh ${host}
  code --remote ssh-remote+${host} ${quote(folder)}
  T3 Code: Settings > Environments > Add environment > SSH, with the host below

When you are done: crablet delete ${quote(name)}`
    )
    if (!(await isSshSetUp(process.env)))
      warn("Once on this computer, so that the host works: crablet ssh-setup")
    await print(host)
  })
}

export function addTaskCommand(program: Command) {
  const command = program
    .command("task")
    .summary("Start a sandbox for one task, on its own branch")
    .description(
      `Start a sandbox for one task, with your repository on a branch of its own, and print the host to connect your editor or agent app to.

The branch has the task's name. If the repository has it already, you go on with it, and otherwise it starts from the default branch.

With --repo alone, this clones the repository into a new sandbox. To skip that and the installing, prepare a sandbox once and start each task from it. With --fork, the task gets a copy of it as it is now, and its servers run there too. With --snapshot, it gets the files that you saved with crablet snapshot create.

It works as the user ubuntu, who has sudo, because some agents refuse to work without asking as root. A copy, or a sandbox from a snapshot, has the user it was made with.`
    )
    .argument("<name>", "a name for the task, such as fix-login")
  addTaskOptions(command)
    .option("--json", "print JSON")
    .addHelpText(
      "after",
      `
Examples:
  crablet task fix-login --repo you/project
  crablet task fix-login --fork project
  crablet task review --snapshot project --branch someone/their-branch
  crablet task fix-login --repo you/private --secret github.com=GITHUB_TOKEN`
    )
    .action(task)
}
