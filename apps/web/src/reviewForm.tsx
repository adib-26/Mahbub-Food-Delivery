import { useState, type FormEvent } from 'react';
import { api } from './api';

export type ReviewTarget = 'RESTAURANT' | 'RIDER';

type ReviewFormProps = {
  orderId: string;
  target: ReviewTarget;
  targetName?: string | null;
  onDone: () => void;
  onCancel: () => void;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export function reviewTargetLabel(target: ReviewTarget) {
  return target === 'RIDER' ? 'rider' : 'restaurant';
}

export function ReviewForm({ orderId, target, targetName, onDone, onCancel }: ReviewFormProps) {
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const label = reviewTargetLabel(target);
  const subject = targetName || (target === 'RIDER' ? 'your rider' : 'this restaurant');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      await api('/reviews', {
        method: 'POST',
        body: JSON.stringify({ orderId, target, rating, comment: comment.trim() || undefined }),
      });
      onDone();
    } catch (requestError) {
      setError(errorMessage(requestError));
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="rounded-xl bg-cream p-4">
      <div className="mb-3">
        <p className="font-black">Rate {subject}</p>
        <p className="mt-1 text-xs text-slate-500">Your feedback helps improve future orders.</p>
      </div>
      {error && (
        <p className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
      <div className="mb-3 flex items-center gap-1" role="radiogroup" aria-label={`Rate ${subject}`}>
        {[1, 2, 3, 4, 5].map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={value === rating}
            aria-label={`${value} star${value > 1 ? 's' : ''}`}
            className={`text-2xl transition ${value <= rating ? 'text-amber-500' : 'text-slate-300 hover:text-amber-300'}`}
            onClick={() => setRating(value)}
          >
            ★
          </button>
        ))}
      </div>
      <label className="block text-xs font-bold text-slate-600" htmlFor={`review-comment-${orderId}-${target}`}>
        Share your experience <span className="font-normal">(optional)</span>
      </label>
      <textarea
        id={`review-comment-${orderId}-${target}`}
        className="field mt-1.5"
        rows={2}
        maxLength={1000}
        placeholder={target === 'RIDER' ? 'How was the delivery?' : 'How was the food and service?'}
        value={comment}
        onChange={(event) => setComment(event.target.value)}
      />
      <div className="flex flex-wrap gap-3">
        <button
          className="rounded-xl bg-brand px-5 py-2 text-sm font-bold text-white transition hover:bg-emerald-800 disabled:opacity-60"
          disabled={saving}
        >
          {saving ? 'Submitting…' : `Submit ${label} review`}
        </button>
        <button
          type="button"
          className="rounded-xl border border-sage px-5 py-2 text-sm font-bold transition hover:bg-sage"
          onClick={onCancel}
          disabled={saving}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
