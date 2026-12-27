// brokk's view Table: shadcn/ui's Table, inside a box that scrolls sideways
// when the table is wider than the screen. Every cell is plain text.

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export function ViewTable({
  columns,
  rows,
}: {
  columns: readonly string[];
  rows: readonly (readonly string[])[];
}) {
  return (
    <div
      className="max-w-full min-w-0 rounded-lg border"
      data-testid="view-table"
    >
      {/* The Table's own container scrolls sideways; columns keep a
          readable width rather than squeezing to fit a phone. */}
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map((c, i) => (
              <TableHead
                key={i}
                className="h-auto min-w-28 py-2 align-bottom whitespace-pre-wrap wrap-break-word"
              >
                {c}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, r) => (
            <TableRow key={r}>
              {columns.map((_, c) => (
                <TableCell
                  key={c}
                  className="max-w-80 min-w-28 align-top whitespace-pre-wrap wrap-break-word"
                >
                  {row[c] ?? ""}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
