/**
 * Node 18 没有全局的 crypto（19 起才默认有）。服务端那份解析代码算摘要用的是 Web Crypto（crypto.subtle：
 * Alertmanager 的分组、Grafana 和 Uptime Kuma 的 id），少了它这些 webhook 每次都会出错。
 * main.mjs 第一个 import 它：打包后排在所有代码前面，别的模块用到 crypto 之前已经补上
 */
import { webcrypto } from "node:crypto";

if (!globalThis.crypto) globalThis.crypto = webcrypto;
