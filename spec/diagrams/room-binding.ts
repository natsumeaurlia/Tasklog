/** Deployments may only carry forward the existing private room Worker, never guess a namespace. */
export interface DiagramRoomBinding {
  name: 'DIAGRAM_ROOMS';
  type: 'durable_object_namespace';
  class_name: 'DiagramRoom';
  script_name: string;
}

interface WorkerBinding {
  name: string;
  type: string;
  class_name?: unknown;
  script_name?: unknown;
  environment?: unknown;
  dispatch_namespace?: unknown;
}

export function existingDiagramRoom(bindings: WorkerBinding[], appName: string): DiagramRoomBinding | undefined {
  const matching = bindings.filter((entry) => entry.name === 'DIAGRAM_ROOMS');
  const [binding] = matching;
  if (
    matching.length !== 1 ||
    binding.type !== 'durable_object_namespace' ||
    binding.class_name !== 'DiagramRoom' ||
    typeof binding.script_name !== 'string' ||
    binding.script_name === appName ||
    !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(binding.script_name) ||
    binding.environment != null ||
    binding.dispatch_namespace != null
  )
    return undefined;
  return { name: 'DIAGRAM_ROOMS', type: 'durable_object_namespace', class_name: 'DiagramRoom', script_name: binding.script_name };
}
