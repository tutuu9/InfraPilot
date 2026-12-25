import { LinkButton } from '@/components/ui';

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center p-4 text-center">
      <div>
        <h1 className="text-lg font-semibold">This page does not exist</h1>
        <LinkButton href="/" className="mt-4">
          Back to the overview
        </LinkButton>
      </div>
    </main>
  );
}
