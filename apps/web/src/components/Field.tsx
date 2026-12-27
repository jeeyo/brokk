// Labelled form controls. The label wraps its control, so the label text
// names it (and the browser tests find it by that text). Check and switch
// rows are at least 44 pixels tall: the whole row is the touch target.

import type { ReactNode } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export function Field({
  label,
  children,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Label className={cn("grid min-w-0 gap-1.5 font-normal", className)}>
      <span className="text-sm leading-snug text-muted-foreground">
        {label}
      </span>
      {children}
    </Label>
  );
}

/** A group of fields with a heading of its own. */
export function FieldGroup({
  legend,
  children,
  className,
}: {
  legend: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <fieldset className={cn("grid min-w-0 gap-3 border-0 p-0 py-1", className)}>
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      {children}
    </fieldset>
  );
}

export function CheckField({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 font-normal">
      <Checkbox
        className="size-5"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
      />
      {label}
    </Label>
  );
}

export function SwitchField({
  label,
  checked,
  onChange,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 font-normal">
      <Switch checked={checked} onCheckedChange={onChange} />
      {label}
    </Label>
  );
}
