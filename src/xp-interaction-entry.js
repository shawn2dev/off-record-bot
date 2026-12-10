import { DurableObject } from 'cloudflare:workers';
import worker, {
  XpInteractionCoordinator as Coordinator,
} from './xp-interaction-worker.js';

export class XpInteractionCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.coordinator = new Coordinator(ctx, env);
  }

  fetch(request) {
    return this.coordinator.fetch(request);
  }

  alarm() {
    return this.coordinator.alarm();
  }
}

export default worker;
