import { readFileSync } from 'node:fs';

type Catalog = {
  components: {
    id: string;
    title: string;
    tier: string;
    group?: string;
    description: string;
    modes: string[];
    available?: boolean;
    plan?: boolean;
    connectSite?: string;
    install?: { ramMiB?: number; site?: string };
    requires?: Record<string, string[]>;
    connect?: {
      key: string;
      prompt: string;
      secret?: boolean;
      default?: string;
      validate?: string;
    }[];
    offers?: { name: string; url: string; free: string; checked: string }[];
  }[];
  organizationIntegrations?: {
    id: string;
    title: string;
    description: string;
    setup: '/settings/webhooks';
  }[];
};

const config = JSON.parse(
  readFileSync(new URL('../../../config/components.json', import.meta.url), 'utf8'),
) as Catalog;
export const catalog = config.components.filter((c) => c.available !== false);
export const organizationIntegrations = config.organizationIntegrations ?? [];

// Show the prerequisite before approval. Apply cannot install anything outside the plan.
export function catalogActions(
  component: (typeof catalog)[number],
  mode: string,
  modes: ReadonlyMap<string, string>,
) {
  const actions = [{ component: component.id, mode }];
  if (component.requires?.[mode]?.includes('gate:install') && modes.get('gate') !== 'install') {
    actions.unshift({ component: 'gate', mode: 'install' });
  }
  return actions;
}

// The dedicated model settings handle the interdependent provider and credentials fields.
export const connectFields = (id: string) => {
  const fields = catalog.find((c) => c.id === id)?.connect ?? [];
  return fields.some((f) => f.key.startsWith('@') || f.key.startsWith('AI_')) ? [] : fields;
};
