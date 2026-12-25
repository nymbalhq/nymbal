import { useState } from 'react'
import { Sparkles, Check, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useEnhanceProduct } from '@/hooks/useProducts'
import { tid } from '@/lib/testid'
import { cn } from '@/lib/utils'

interface AiEnrichButtonProps {
  productId: string
  field: 'description' | 'alt' | 'title' | 'seoDescription'
  /** The form's texts as they are now, sent as given: an emptied one as ''. */
  context: {
    name?: string | undefined
    description?: string | undefined
    shortDescription?: string | undefined
  }
  onApply: (suggestion: string) => void
  className?: string | undefined
}

export function AiEnrichButton({ productId, field, context, onApply, className }: AiEnrichButtonProps) {
  const [suggestion, setSuggestion] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const enhance = useEnhanceProduct()

  const handleEnhance = () => {
    setSuggestion(null)
    setWarnings([])
    const contextRecord: Record<string, string> = {}
    for (const key of ['name', 'description', 'shortDescription'] as const) {
      const value = context[key]
      if (value !== undefined) contextRecord[key] = value
    }
    // A failure stays on the mutation as its error, shown below until the next click starts again.
    enhance.mutate(
      { id: productId, field, context: contextRecord },
      {
        onSuccess: (result) => {
          setSuggestion(result.suggestion)
          setWarnings(result.warnings)
        },
      },
    )
  }

  const handleApply = () => {
    if (suggestion) {
      onApply(suggestion)
      setSuggestion(null)
      setWarnings([])
    }
  }

  const handleDismiss = () => {
    setSuggestion(null)
    setWarnings([])
  }

  return (
    <div className={cn('space-y-2', className)} data-testid={tid('product', 'ai-enrich', field)}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={handleEnhance}
        disabled={enhance.isPending}
        className="gap-1.5 text-xs text-purple-700 border-purple-200 hover:bg-purple-50 hover:border-purple-300"
      >
        <Sparkles className={cn('h-3.5 w-3.5', enhance.isPending && 'animate-spin')} />
        {enhance.isPending ? 'Enhancing...' : 'Enhance with AI'}
      </Button>

      {enhance.error && (
        <p
          className="text-xs text-red-600"
          role="alert"
          data-testid={tid('product', 'ai-enrich', field, 'error')}
        >
          {enhance.error.message}
        </p>
      )}

      {suggestion && (
        <div className="rounded-md border border-purple-200 bg-purple-50 p-3 space-y-2">
          <p className="text-xs font-medium text-purple-800 uppercase tracking-wider">AI Suggestion</p>
          <p className="text-sm text-zinc-700 whitespace-pre-wrap">{suggestion}</p>
          {warnings.length > 0 && (
            <div
              role="alert"
              data-testid={tid('product', 'ai-enrich', field, 'warnings')}
              className="space-y-1 text-xs text-amber-800"
            >
              {warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          )}
          <div className="flex gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              onClick={handleApply}
              className="gap-1.5 bg-purple-600 hover:bg-purple-700 text-white text-xs"
            >
              <Check className="h-3.5 w-3.5" />
              {warnings.length > 0 ? 'Apply anyway' : 'Apply'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleDismiss}
              className="gap-1.5 text-zinc-500 text-xs"
            >
              <X className="h-3.5 w-3.5" />
              Dismiss
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
