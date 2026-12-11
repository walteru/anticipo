// Mesh expects these Node globals; import this before it.
import { Buffer } from "buffer";
import process from "process/browser";

Object.assign(globalThis, { Buffer, process });
