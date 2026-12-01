#!/usr/bin/env bun
import { initApp } from "./init.ts";
const [, , cmd, arg, ..._rest] = process.argv;
if (cmd === "init" && arg) { console.log(initApp(arg)); }
else { console.log("usage: tenon init <name>"); process.exit(cmd === "init" ? 1 : 0); }
