/** Three dots that breathe one after another while a bot works. */
export function TypingDots() {
  return (
    <span aria-hidden className="inline-flex items-center gap-1">
      {[0, 160, 320].map((delay) => (
        <span
          key={delay}
          className="size-1.5 animate-typing rounded-full bg-current"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}
