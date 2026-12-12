// Exercise the packaged entry and real UI in a browser when the native server isn't installed.
import { createRequire } from "node:module";
import { mkdtemp, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
const { chromium } = createRequire(
  resolve(realpathSync("node_modules/@wealthfolio/addon-sdk"), "../../package.json"),
)("@playwright/test");
const root = realpathSync(await mkdtemp(join(tmpdir(), "statement-check-")));
await symlink(resolve("node_modules"), join(root, "node_modules"));
await symlink(resolve("dist"), join(root, "addon"));
await writeFile(
  join(root, "index.html"),
  '<div id="app"></div><script type="module" src="/check.jsx"></script>',
);
await writeFile(
  join(root, "check.jsx"),
  `
import React from "react";
import { createRoot } from "react-dom/client";
import { FormattingProvider } from "@wealthfolio/ui";

import "./addon/unified-statement-import-addon.css";
import enable from "./addon/addon.js";
const stored=window.records=[];
let Page;
enable({router:{add:route=>Page=route.component,setLeaveGuard:async()=>{}},api:{
  accounts:{getAll:async()=>[{id:"cash",accountType:"CASH",currency:"CNY",name:"现金",isActive:true}]},
  activities:{getAll:async()=>[...stored], saveMany:async({creates})=>{
    const created=creates.map((a,i)=>({...a,id:String(i),notes:a.comment}));
    stored.push(...created); return {created,updated:[],deleted:[],errors:[]};
  }},
  storage:{get:async key=>key==="payment-account-mappings-v1"?JSON.stringify({"账户余额":"cash"}):null,set:async()=>{},delete:async()=>{}}
}});
createRoot(document.getElementById("app")).render(<FormattingProvider locale="zh-CN" uiLocale="zh" timezone="Asia/Shanghai" currencyFormattingRegions={{}}><Page/></FormattingProvider>);
`,
);
const config = { root, configFile: false, logLevel: "error", resolve: { dedupe: ["react", "react-dom"] } };
await build({ ...config, build: { target: "esnext", minify: false } });
const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await chromium.launch({ channel: process.env.STATEMENT_BROWSER, headless: true, timeout: 12000 });
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (error) => console.error(error));
  await page.goto(server.resolvedUrls.local[0]);
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await page
    .locator('input[type="file"]')
    .setInputFiles({
      name: "check.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注\n2025/12/31 14:23,餐饮美食,测试店铺,/,午餐,支出,12.30,账户余额,交易成功,test-123,sample,",
      ),
    });
  await click("补齐映射");
  await click("保存映射并预览");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await click("提交确认");
  await click("导入 1 笔");
  await page.getByText("导入完成", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.records.map((a) => a.amount)), ["12.30"]);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByText("继续处理", { exact: false }).first().waitFor();
  console.log("Packaged addon browser smoke passed");
} finally {
  await browser?.close();
  server.httpServer.close();
}
