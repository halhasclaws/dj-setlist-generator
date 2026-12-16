import { OperatorStatusBadge } from "@/components/operator/operator-ui";

type StatusPillProps = {
  align?: "left" | "right";
  /** Column name shown above the pill when a table collapses to stacked rows on phones. */
  cellLabel?: string;
  status: string;
};

export function StatusPill({ status, align = "left", cellLabel }: StatusPillProps) {
  return <OperatorStatusBadge align={align} cellLabel={cellLabel} status={status} />;
}
