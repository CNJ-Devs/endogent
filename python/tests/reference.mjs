import { readFileSync } from "node:fs";
import * as server from "endogent/server";

const [layer, name] = process.argv.slice(2);
const args = JSON.parse(readFileSync(0, "utf8"));
const api = await import("endogent/" + layer);

const adapters = {
  resolveProtocolSequence(requests) {
    return requests.map(server.createProtocolResolver());
  },
  resolveRouteId(signals, routes, explicit) {
    const candidates = routes.map(route => ({ ...route, match: () => route.score }));
    return server.resolveRoute(signals, candidates, explicit).id;
  },
  readSurface(options, readOptions) {
    const { read, ...descriptor } = server.defineAppSurface(options);
    return { ...descriptor, result: read(readOptions) };
  },
  async validate(schema, values) {
    const { default: Ajv } = await import("ajv/dist/2020.js");
    const check = new Ajv({ strict: true }).compile(schema);
    return values.map(value => check(value));
  },
};

const operation = adapters[name] ?? api[name];
const value = typeof operation === "function" ? await operation(...args) : operation;
process.stdout.write(JSON.stringify(value));
