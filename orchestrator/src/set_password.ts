#!/usr/bin/env node
/**
 * 设置局域网单用户登录的用户名与密码。
 *
 * 用法:
 *   scripts/set-password --username admin            # 交互输入(或把密码从 stdin 传进来)
 *   printf '%s' 'your-password' | node orchestrator/src/set_password.ts --username admin
 *
 * 密码只保存 scrypt 哈希到 <数据根>/auth.json(权限 0600);每次设置都会轮换会话密钥,
 * 之前登录的浏览器需要重新登录。密码不会打印、不会进日志。
 */
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { MIN_PASSWORD_LEN, UserAuthError, saveUserAuth } from "./user_auth.ts";

function repoRootFromHere(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(`请输入登录密码（至少 ${MIN_PASSWORD_LEN} 位，输入可见）: `);
      return answer.replace(/\r?\n$/, "");
    } finally { rl.close(); }
  }
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data.replace(/\r?\n$/, "");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let username = "admin";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--username") {
      username = args[++i] ?? "";
      if (!username) throw new UserAuthError("bad_username", "--username 后面要跟用户名");
    } else if (arg.startsWith("--username=")) {
      username = arg.slice("--username=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log("用法: scripts/set-password [--username <用户名>]\n密码从标准输入读取(终端可直接输入)。");
      return;
    } else {
      throw new UserAuthError("bad_args", `未知参数:${arg}`);
    }
  }
  const password = await readPassword();
  const config = saveUserAuth(repoRootFromHere(), username, password);
  console.log(`已设置单用户登录：用户名 ${config.username}（密码只保存 scrypt 哈希，文件 .local/auth.json 权限 0600）`);
  console.log("使用 VRA_LAN=1 启动局域网页面后，打开页面需要用这个用户名和密码登录；之前的登录会话已失效。");
}

main().catch((error) => {
  console.error(`[set-password] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
