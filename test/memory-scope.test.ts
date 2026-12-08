/**
 * 记忆分层：项目 > 角色 > 全局
 *
 * 锁的行为只有三条，但每条都对应一个真实的坏结果：
 *  1. 写只写最具体那层 —— 否则「这条约定属于谁」永久说不清；
 *  2. 读从近到远 —— 否则换个项目会看到上一个项目的约定；
 *  3. 同 key 近的覆盖远的 —— 否则项目想改约定得先把全局那份删掉。
 */

import { describe, it, expect } from "vitest";
import { InMemoryLongTerm, ScopedMemory, scopedNamespaces } from "../src/memory.js";

describe("记忆作用域", () => {
  it("命名空间按 项目 → 角色 → 全局 排列，近的在前", () => {
    expect(scopedNamespaces("user", { project: "pocketagent", role: "reviewer" })).toEqual([
      "project:pocketagent/user",
      "role:reviewer/user",
      "user",
    ]);
    expect(scopedNamespaces("user", {})).toEqual(["user"]);
  });

  it("写只写最具体的一层，不写穿三层", async () => {
    const base = new InMemoryLongTerm();
    const mem = new ScopedMemory(base, { project: "pocketagent" });
    await mem.set("user", "pkg", "用 pnpm");
    expect(await base.get("project:pocketagent/user", "pkg")).toBe("用 pnpm");
    expect(await base.get("user", "pkg")).toBeUndefined();
  });

  it("换项目看不到上一个项目的约定，但仍能看到全局的", async () => {
    const base = new InMemoryLongTerm();
    await new ScopedMemory(base, { project: "a" }).set("user", "pkg", "用 pnpm");
    await new ScopedMemory(base, {}).set("user", "lang", "中文");

    const other = new ScopedMemory(base, { project: "b" });
    expect(await other.get("user", "pkg")).toBeUndefined();
    expect(await other.get("user", "lang")).toBe("中文");
  });

  it("同 key 近的覆盖远的：项目层能改掉全局层的默认", async () => {
    const base = new InMemoryLongTerm();
    await new ScopedMemory(base, {}).set("user", "pkg", "用 npm");
    await new ScopedMemory(base, { project: "pocketagent" }).set("user", "pkg", "用 pnpm");

    const mem = new ScopedMemory(base, { project: "pocketagent" });
    expect(await mem.get("user", "pkg")).toBe("用 pnpm");
    const all = await mem.all("user");
    expect(all.filter((i) => i.key === "pkg")).toHaveLength(1);
    expect(all[0].value).toBe("用 pnpm");
  });

  it("角色层夹在中间：没有项目约定时用它", async () => {
    const base = new InMemoryLongTerm();
    await new ScopedMemory(base, { role: "reviewer" }).set("user", "tone", "直接说问题");
    const mem = new ScopedMemory(base, { role: "reviewer", project: "x" });
    expect(await mem.get("user", "tone")).toBe("直接说问题");
  });
});
