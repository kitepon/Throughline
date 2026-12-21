/**
 * First option a command does not know (or null), checked before the command touches files, the DB or the terminal.
 * `valued` options take the next argument as their value.
 */
export function unknownOption(args, { flags = [], valued = [] }) {
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) { i++; continue; }
    if (!flags.includes(args[i])) return args[i];
  }
  return null;
}
