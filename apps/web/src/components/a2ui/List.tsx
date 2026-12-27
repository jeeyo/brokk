// brokk's view List: its children one under another. The outermost list is
// the view's column; a list inside it is drawn with shadcn/ui's list style
// (bullets), since there it reads as a list of items.

import { Children, createContext, useContext, type ReactNode } from "react";
import { cn } from "@/lib/utils";

const Depth = createContext(0);

export function ViewList({ children }: { children: ReactNode }) {
  const depth = useContext(Depth);
  const nested = depth > 0;
  return (
    <Depth.Provider value={depth + 1}>
      <ul
        className={cn(
          "m-0 min-w-0",
          nested
            ? "ml-6 list-disc p-0 [&>li]:mt-2 first:[&>li]:mt-0"
            : "grid list-none gap-3 p-0",
        )}
        data-testid="view-list"
      >
        {Children.map(children, (child) => (
          <li className="min-w-0">{child}</li>
        ))}
      </ul>
    </Depth.Provider>
  );
}
