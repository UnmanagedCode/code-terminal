An agent may need a password typed, or you both need to watch a server. Code Terminal puts shells in cc that you and your agents can share. For each shell, you decide whether agents can read it or type in it.

![Example: an agent's shell with its access menu open: Private, Agents can read, and Agents can type (selected).](images/shared.light.webp)

## Split a tab

Watch a server and run commands at once. Split a pane side by side or stacked, and drag the dividers.

![Example: three Private shells of one tab, split: a diff on the left, a log and a status on the right.](images/splits.light.webp)

## Use a shell from your phone

Answer a prompt away from your desk. A bar under the shell adds the keys a phone keyboard lacks.

![Example: a billing-api shell on a phone, with the extra-keys bar under it.](images/phone.light.webp)

## What it adds to cc

- A Terminal page, and "Open terminal" in each project and worktree menu.
- Agent tools to open a shell for you and, if you allow it, read it, type in it or wait for a command. Agents can close shells they opened, if those allow typing.
- A skill that tells agents when to open a shell for you.
- The `cct` command, which opens the same shells from an ordinary terminal. Download it from the tab bar's terminal icon.

## Good to know

- In zsh and recent bash versions, once you start typing at a shell's prompt, agents cannot type there until you press Enter or Ctrl+C. Inside a program, password prompt or SSH session they still can.
- Your own shells start Private. A shell an agent opens starts as Agents can type.
- Access settings are not a security barrier. Any program on this machine, including an agent's Bash, can change them.
- In bash and zsh, what you type in a Private shell still goes into the project's shared history, which agents can read.
- Closing your own shell stops everything in it at once. A running shell that an agent opened asks first. Restarting cc or the plugin ends all shells.
- cc has no sign-in, and neither does this plugin: anyone who can open cc can open shells, type in them and change their access. Each shell runs as your user.
