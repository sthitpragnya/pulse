import { NotAvailable } from '../../components/ui.tsx';
import type { ScreenProps } from '../../main.tsx';
import { paths } from '../../../contracts/paths.ts';
import { Ai, Grants, Labels } from './Access.tsx';
import { Audit } from './Audit.tsx';
import { AddMetric, EditMetric } from './MetricForm.tsx';
import { Metrics } from './Metrics.tsx';
import { EditGroup, People } from './People.tsx';
import { AddConnection, ReplaceKey, Tools } from './Tools.tsx';

/** The admin screens. A form has an address below its list's, so that Back and reload work as anywhere. */
export function Admin({ path, ...props }: { path: string } & ScreenProps) {
  const [, area, sub] = path.match(/^(\/admin\/[a-z]+)(?:\/([a-z0-9-]+))?$/) ?? [];
  switch (area) {
    case paths.people: return sub ? <EditGroup id={sub} {...props} /> : <People {...props} />;
    case paths.tools: return !sub ? <Tools {...props} /> : sub === 'new' ? <AddConnection {...props} /> : <ReplaceKey id={sub} {...props} />;
    case paths.metricsAdmin: return !sub ? <Metrics {...props} /> : sub === 'new' ? <AddMetric {...props} /> : <EditMetric id={sub} {...props} />;
    case paths.access:
      if (!sub) return <Grants {...props} />;
      if (sub === 'labels') return <Labels {...props} />;
      if (sub === 'ai') return <Ai {...props} />;
      break;
    case paths.audit: if (!sub) return <Audit {...props} />;
  }
  return <NotAvailable />;
}
