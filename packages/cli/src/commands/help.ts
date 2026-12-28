// help, version

import type { Command } from "commander"

import { print } from "../output.ts"
import { VERSION } from "../version.ts"

/** Call it last: it gives every command that is there a pointer to its help. */
export function addHelpCommands(program: Command) {
  // Commander's own takes one name, so not `help file list`.
  program
    .command("help", { hidden: true })
    .description("Show the commands, or how to use one of them")
    .argument("[command...]", "such as run, or file list")
    .action((names: string[]) => {
      let command: Command = program
      for (const name of names) {
        const next = command.commands.find(
          (one) => one.name() === name || one.aliases().includes(name)
        )
        if (!next) command.error(`error: unknown command '${name}'`)
        command = next
      }
      command.help()
    })
  program
    .command("version", { hidden: true })
    .description("Show the version")
    .action(() => print(VERSION))
  pointToHelp(program, "")
}

/** What follows an error in the command line: how it is written. */
function pointToHelp(command: Command, parents: string) {
  const name = parents + command.name()
  command.showHelpAfterError(
    `\nUsage: ${name} ${command.usage()}\nFor more: ${name} --help`
  )
  for (const one of command.commands) pointToHelp(one, `${name} `)
}
