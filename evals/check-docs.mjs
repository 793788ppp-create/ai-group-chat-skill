#!/usr/bin/env node
// 离线文档一致性自查：只读本地 Markdown，不发网络请求、不需要 key。
// 检查：相对链接可达、版本号 v0.5.1、核心规则/四工具/七模式/独立核心架构关键词齐全。
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mdFiles = ["SKILL.md", "README.md", "README.en.md", "evals/README.md"];
for (const f of readdirSync(join(root, "references"))) {
  if (f.endsWith(".md")) mdFiles.push(join("references", f));
}

let failures = 0;
const fail = (msg) => { failures++; console.error("FAIL:", msg); };

// 1) 相对链接可达
for (const rel of mdFiles) {
  const text = readFileSync(join(root, rel), "utf8");
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = m[1].split("#")[0].trim();
    if (!target || /^(https?:|mailto:)/.test(target)) continue;
    if (!existsSync(resolve(dirname(join(root, rel)), target))) {
      fail(`${rel} 链接断链: ${m[1]}`);
    }
  }
}

// 2) 版本号
for (const rel of ["SKILL.md", "README.md", "README.en.md"]) {
  if (!readFileSync(join(root, rel), "utf8").includes("v0.5.1")) {
    fail(`${rel} 未标注 v0.5.1`);
  }
}

// 3) SKILL.md 核心内容齐全
const skill = readFileSync(join(root, "SKILL.md"), "utf8");
const required = [
  // 核心规则
  "已有插件优先", "零真实调用", "敏感材料发送前确认", "不虚构成员发言",
  "不编造费用", "不假装联网", "用户掌握成员与模型选择权",
  // 四工具
  "ai_group_chat", "ai_group_chat_check", "ai_group_chat_members", "ai_group_chat_stop",
  // 七模式
  "independent", "roundtable", "debate", "review", "专家会诊", "匿名评审", "共识决策",
  // 关键语义
  "空数组报错", "月度预算熔断", "ai-group-chat-usage.json", "enabled",
  "独立回答 + 交叉审查 + 主持人总结",
  // 独立核心架构
  "独立核心", "core/", "shells/pwa", "不依赖 DSH",
];
for (const kw of required) {
  if (!skill.includes(kw)) fail(`SKILL.md 缺少关键词: ${kw}`);
}

// 4) 禁止的错误口径不得复活：设置页与服务端"同步/对齐"（实为本地草稿无同步）
for (const rel of mdFiles) {
  const text = readFileSync(join(root, rel), "utf8");
  for (const bad of ["设置页开关与服务端状态对齐", "设置页与服务端对齐",
    "页面停用 = 服务端停用", "设置页开关与服务端一致"]) {
    if (text.includes(bad)) fail(`${rel} 含错误口径: ${bad}`);
  }
}
for (const kw of ["本地草稿", "确认门在核心层强制", "只能收紧"]) {
  if (!skill.includes(kw)) fail(`SKILL.md 缺少 v0.5.1 关键词: ${kw}`);
}

// 5) 成本示例修正数字在成本分册
const cost = readFileSync(join(root, "references/cost-control.md"), "utf8");
for (const kw of ["220,800", "22 万", "24 万"]) {
  if (!cost.includes(kw)) fail(`references/cost-control.md 缺少修正示例数字: ${kw}`);
}

if (failures) {
  console.error(`\n${failures} 项不通过`);
  process.exit(1);
}
console.log(`OK: ${mdFiles.length} 个 Markdown 文件链接可达，版本与核心关键词齐全。`);
