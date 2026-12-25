// Loads the geometry libraries and hands back an engine; used by the worker, the page (if workers are blocked) and the tests.
import Module from './vendor/manifold.js';
import { MeshoptSimplifier } from './vendor/meshopt_simplifier.js';
import { makeEngine } from './engine.js?v=1.0.0';
export async function start(options) {
  const [M] = await Promise.all([Module(options), MeshoptSimplifier.ready]);
  M.setup();
  return makeEngine(M, MeshoptSimplifier);
}
