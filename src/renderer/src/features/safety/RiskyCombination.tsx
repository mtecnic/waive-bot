import { TrifectaCard } from './TrifectaCard';
import type { TrifectaCardProps } from './TrifectaCard';

export type RiskyCombinationProps = TrifectaCardProps;

/**
 * The name the Bots page mounts. The notice itself is `TrifectaCard`; this
 * keeps the page's import working whichever name it uses.
 */
export function RiskyCombination(props: RiskyCombinationProps) {
  return <TrifectaCard {...props} />;
}
