import { bindAuthority } from "../connector-authority";
import { operationContext } from "./github-authority-shadow";
import { digest } from "./declarations/content";
import type { Proof } from "./declarations";
import { visibleReviewSources } from "./github-personal-review";
import type { OperationRequest } from "./github-operation";

type Source = Parameters<typeof visibleReviewSources>[1][number];

/** Origin Brain's stored source record and the frozen PR are the only inputs. */
export async function reviewDisclosure(r: OperationRequest, stored: Source[]) {
  const ctx = operationContext(r);
  const destination = JSON.stringify(["github", r.repoId, r.number]);
  const run = r.origin.run;
  const revision = await digest(stored);
  const visibility = visibleReviewSources(r.repo, stored);
  const proofs: Proof[] = visibility.map((visible, index) => ({
    source: JSON.stringify([run, index]),
    resource: ctx.resource,
    revision,
    audiences: visible ? [destination] : [],
  }));
  const ports = bindAuthority(ctx, "github", "account", {
    disclosure: () => (run ? { destination, sources: proofs } : null),
  });
  return { ctx, destination, proofs: structuredClone(proofs), ports };
}

export async function observeDisclosure(r: OperationRequest, stored: Source[], live: boolean) {
  const { ctx, destination, proofs, ports } = await reviewDisclosure(r, stored);
  const result = await ports.mayDisclose(ctx, proofs, destination);
  if (result !== live)
    console.warn(
      JSON.stringify({ connector_authority: "shadow", port: "mayDisclose", live, shadow: result }),
    );
}
