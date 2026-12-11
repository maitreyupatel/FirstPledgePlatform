import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import SafetyBadge from "./SafetyBadge";
import { ExternalLink, Search } from "lucide-react";
import { classifyCitation, type CitationInfo } from "@shared/citations";

type SafetyStatus = "safe" | "caution" | "banned";

interface Ingredient {
  name: string;
  status: SafetyStatus;
  rationale: string;
  sourceUrl: string;
}

interface IngredientAccordionProps {
  ingredients: Ingredient[];
}

/** Heading over the link: a search is never presented as a source. */
function linkHeading(cite: CitationInfo): string {
  if (cite.kind === "search") return "Search link";
  if (cite.kind === "homepage" || cite.kind === "other") return "Link";
  return "Reference";
}

function linkCaption(cite: CitationInfo): string | null {
  if (cite.kind === "search") return `Opens search results on ${cite.publisher}. It is not a source for this rating.`;
  if (cite.kind === "homepage") return `This is the ${cite.publisher} home page, not a page about this ingredient.`;
  return null;
}

export default function IngredientAccordion({ ingredients }: IngredientAccordionProps) {
  return (
    <Accordion type="single" collapsible className="space-y-3">
      {ingredients.map((ingredient, index) => {
        const cite = classifyCitation(ingredient.sourceUrl);
        const caption = linkCaption(cite);
        return (
          <AccordionItem
            key={index}
            value={`item-${index}`}
            className="glass rounded-2xl px-6 border-none data-[state=open]:glass-strong transition-all duration-300"
            data-testid={`accordion-ingredient-${index}`}
          >
            <AccordionTrigger className="hover:no-underline py-5">
              <div className="flex items-center gap-3 flex-1">
                <SafetyBadge status={ingredient.status} size="sm" />
                <span className="font-semibold text-left text-base text-foreground">{ingredient.name}</span>
              </div>
            </AccordionTrigger>
            <AccordionContent className="pb-6 pt-2 space-y-4">
              <div className="space-y-4">
                <div>
                  <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Safety Rating
                  </span>
                  <div className="mt-2">
                    <SafetyBadge status={ingredient.status} showLabel />
                  </div>
                </div>

                <div>
                  <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                    Analysis
                  </span>
                  <p className="mt-2 leading-relaxed text-foreground">{ingredient.rationale}</p>
                </div>

                {cite.href && (
                  <div>
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      {linkHeading(cite)}
                    </span>
                    <a
                      href={cite.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-2 flex w-fit items-center gap-2 text-primary hover:underline font-medium"
                      data-testid={`link-source-${index}`}
                      data-citation-kind={cite.kind}
                    >
                      {cite.kind === "search" && <Search className="h-4 w-4" aria-hidden="true" />}
                      <span>{cite.label}</span>
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />
                    </a>
                    {caption && <p className="mt-1 text-xs text-muted-foreground">{caption}</p>}
                  </div>
                )}
              </div>
            </AccordionContent>
          </AccordionItem>
        );
      })}
    </Accordion>
  );
}
