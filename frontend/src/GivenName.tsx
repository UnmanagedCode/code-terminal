// A name an agent gave a shell, or the title a program gave it, inside one of the
// page's own sentences. It is set apart as one unit by weight and background, since
// it may hold quotes and separators that would otherwise read as the sentence's.
export function GivenName({ children }: { children: string | null }) {
  return <>“<bdi className="given-name">{children}</bdi>”</>;
}
