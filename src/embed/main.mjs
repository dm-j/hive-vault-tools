#!/usr/bin/env node
// Embedding gateway as its own process. Configuration is environment-only (see docs/offbox-embeddings.md).
import { startGateway } from "./start.mjs";
try { startGateway(); } catch (e) { console.error(e.message); process.exit(64); }
