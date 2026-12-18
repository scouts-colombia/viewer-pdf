#!/usr/bin/env node
import { resolve } from 'node:path';
import { copyPdfjsAssets } from './copy-assets.mjs';

const destArg = process.argv[2] ?? 'public/pdfjs';
const destBaseDir = resolve(process.cwd(), destArg);
copyPdfjsAssets({ destBaseDir });
