import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { addMonths, paise, type MonthKey, type Paise } from '@money-plant/core';
import { BudgetSheet } from '@/components/budget-sheet';
import { formatDate, formatMonth, formatAmount as rupees } from '@/components/format';
import { roundingText } from '@/components/budget-sheet';
import { CategoryIcon } from '@/components/sheet';
import { ProgressBar, SectionTitle, radius, useColors, makeStyles, MoneyCard } from '@/components/ui';
import { aiReviewFor, type AiReview } from '@/lib/ai-review';
import { requestNotificationPermission } from '@/lib/notifications';
import { acceptSuggestion, ignoreSuggestion, lastMonth, monthReview, type MonthReview, type ReviewOverspend, type ReviewSuggestion } from '@/lib/review';
import { useIsAdmin } from '@/lib/admin';
import { answerCarries, coverFromReview, coverNames, currentMonth, spreadText, type CarryChoice } from '@/lib/budgets';
import { aiEnabled } from '@/lib/ai-settings';
import { closeMonth, closedAt, reopenMonth, reviewOpenEarly } from '@/lib/review-window';
import { SpreadSheet } from '@/components/spread-sheet';
import { useLedger } from '@/lib/use-ledger';

const monthName = (month: MonthKey) => formatMonth(month).split(' ')[0]!;
const budgetHref = (id: string, month: MonthKey) => `/budget/${id}?month=${month}` as const;

/**
 * BUD-4: the month review. What was spent against the total budget, what
 * went over and why, what is still uncategorised, and budget changes to
 * accept, edit or ignore. With AI on, a write-up from Deva's PC sits above
 * the numbers it was written from (decision 0012).
 */
export default function MonthReviewScreen() {
  const colors = useColors();
  const styles = useStyles();
  const params = useLocalSearchParams<{ month?: string }>();
  const [month, setMonth] = useState<MonthKey>(params.month ?? lastMonth());
  const { data: loaded, reload } = useLedger(
    async () => ({ review: await monthReview(month), closed: await closedAt(month), aiOn: await aiEnabled() }),
    null as { review: MonthReview; closed: string | null; aiOn: boolean } | null,
  );
  const data = loaded?.review ?? null;
  const [editing, setEditing] = useState<ReviewSuggestion | null>(null);
  useEffect(() => {
    reload();
  }, [month, reload]);

  const ai = useAiReview(data && data.month === month ? data : null);

  // Decision 0043: this month's review can be opened in its last hours when the user starts early.
  const latest = month >= (reviewOpenEarly(currentMonth()) ? currentMonth() : lastMonth());
  const early = reviewOpenEarly(month);
  return (
    <>
      <Stack.Screen options={{ title: `${monthName(month)} review` }} />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.months}>
          <Pressable accessibilityRole="button" accessibilityLabel="Previous month" hitSlop={8} onPress={() => setMonth(addMonths(month, -1))} style={styles.arrow}>
            <Feather name="chevron-left" size={22} color={colors.text} />
          </Pressable>
          <Text style={styles.month}>{formatMonth(month)}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next month"
            hitSlop={8}
            disabled={latest}
            onPress={() => setMonth(addMonths(month, 1))}
            style={[styles.arrow, latest && styles.disabled]}
          >
            <Feather name="chevron-right" size={22} color={colors.text} />
          </Pressable>
        </View>
        {data && data.month === month && early && <EarlyNote month={month} closed={loaded!.closed} />}
        {data && data.month === month && early && !loaded!.closed && loaded!.aiOn && data.spent + data.income !== 0 && (
          <View style={styles.aiWaiting}>
            <Text style={styles.meta}>
              The AI write-up is written once {monthName(month)} is closed: at midnight, or now if you tap "I'm done with {monthName(month)}" below.
            </Text>
          </View>
        )}
        {data && data.month === month && <Body review={data} ai={ai} onEdit={setEditing} onIgnored={reload} />}
        {data && data.month === month && early && !loaded!.closed && <CloseButton month={month} />}
      </ScrollView>
      <BudgetSheet
        visible={editing !== null}
        title={`Budget for ${editing?.category.name ?? ''}`}
        note="Applies to every month. You can change one month from the category."
        value={editing?.suggested ?? null}
        onSave={async (limit) => {
          const target = editing!;
          setEditing(null);
          if (limit === null) return;
          await acceptSuggestion(target.categoryId, limit);
          await requestNotificationPermission();
        }}
        onClose={() => setEditing(null)}
      />
    </>
  );
}

/** How often the screen looks again while the write-up is being written. */
const AI_POLL_MS = 20_000;

/** The AI write-up for the review on screen, checked again while the screen is open and the PC is still writing it. */
function useAiReview(review: MonthReview | null): AiReview {
  const [ai, setAi] = useState<AiReview>({ status: 'off' });
  useFocusEffect(
    useCallback(() => {
      if (!review) return;
      let live = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const look = () =>
        aiReviewFor(review)
          .catch((): AiReview => ({ status: 'off' }))
          .then((next) => {
            if (!live) return;
            setAi(next);
            if (next.status === 'waiting') timer = setTimeout(look, AI_POLL_MS);
          });
      setAi({ status: 'off' });
      void look();
      return () => {
        live = false;
        clearTimeout(timer);
      };
    }, [review]),
  );
  return ai;
}

function Body({ review, ai, onEdit, onIgnored }: { review: MonthReview; ai: AiReview; onEdit: (s: ReviewSuggestion) => void; onIgnored: () => void }) {
  const colors = useColors();
  const styles = useStyles();
  const { month } = review;
  const empty = review.spent === 0 && review.income === 0;
  if (empty) return <Text style={styles.meta}>Nothing was recorded in {formatMonth(month)}.</Text>;
  return (
    <>
      <AiWriteUp ai={ai} />
      <Headline review={review} />

      {review.overspends.length > 0 ? (
        <>
          <SectionTitle>What went over</SectionTitle>
          {review.overspends.map((o) => (
            <OverspendCard key={o.categoryId} overspend={o} month={month} cause={causeFor(ai, o.category.name)} />
          ))}
        </>
      ) : (
        <>
          <SectionTitle>Where it went</SectionTitle>
          {review.budget !== null && <Text style={styles.meta}>Every budget stayed within its limit.</Text>}
          {review.biggest.map(({ category, spent }) => (
            <Pressable
              key={category.id}
              accessibilityRole="button"
              onPress={() => router.push(budgetHref(category.id, month))}
              style={({ pressed }) => [styles.card, styles.row, pressed && styles.pressed]}
            >
              <CategoryIcon category={category} />
              <Text style={[styles.name, styles.grow]} numberOfLines={1}>
                {category.name}
              </Text>
              <Text style={styles.amount}>{rupees(spent)}</Text>
            </Pressable>
          ))}
        </>
      )}

      {review.carries.length > 0 && <CarrySection carries={review.carries} month={month} onChanged={onIgnored} />}

      {review.uncategorised && (
        <>
          <SectionTitle>Not sorted yet</SectionTitle>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push(budgetHref(review.uncategorised!.category.id, month))}
            style={({ pressed }) => [styles.card, pressed && styles.pressed]}
          >
            <View style={styles.row}>
              <Feather name="help-circle" size={20} color={colors.warning} />
              <Text style={[styles.name, styles.grow]}>
                {review.uncategorised.count} {review.uncategorised.count === 1 ? 'entry' : 'entries'} without a category
              </Text>
              <Text style={styles.amount}>{rupees(review.uncategorised.amount)}</Text>
            </View>
            <Text style={styles.meta}>
              They count as spending outside your budgets. Pick their categories so this review, and your budgets, show where the money went.
            </Text>
          </Pressable>
        </>
      )}

      {review.suggestions.length > 0 && (
        <>
          <SectionTitle>Suggested changes</SectionTitle>
          <Text style={styles.meta}>From your spending in {monthName(addMonths(month, -2))}, {monthName(addMonths(month, -1))} and {monthName(month)}, rounded up to {roundingText()}.</Text>
          {review.suggestions.map((s) => (
            <SuggestionCard key={s.categoryId} suggestion={s} onEdit={() => onEdit(s)} onIgnored={onIgnored} />
          ))}
        </>
      )}

      {review.moved.length > 0 && (
        <Text style={styles.meta}>
          Not counted as spending: {review.moved.map((m) => `${m.category.name} ${rupees(m.amount)}`).join(', ')}.
        </Text>
      )}
    </>
  );
}

/** Decision 0043: says the month is still open, or when the user closed it, with Reopen. */
function EarlyNote({ month, closed }: { month: MonthKey; closed: string | null }) {
  const styles = useStyles();
  const name = monthName(month);
  if (!closed) {
    return (
      <View style={[styles.note, styles.noteOpen]}>
        <Text style={styles.noteOpenText}>
          <Text style={styles.bold}>Open early.</Text> Entries can still come in until midnight. What you choose below follows {name}'s numbers, so a late entry updates it.
        </Text>
      </View>
    );
  }
  const time = new Date(closed).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return (
    <View style={[styles.note, styles.noteClosed, styles.row]}>
      <Text style={[styles.noteClosedText, styles.grow]}>
        <Text style={styles.bold}>You closed {name} at {time}.</Text> If anything else comes in for {name}, your carries and covers update by themselves.
      </Text>
      <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void reopenMonth(month)}>
        <Text style={styles.link}>Reopen</Text>
      </Pressable>
    </View>
  );
}

/** Decision 0043: "I'm done with November": the AI write-up is asked for now instead of at midnight. */
function CloseButton({ month }: { month: MonthKey }) {
  const styles = useStyles();
  const [busy, setBusy] = useState(false);
  const name = monthName(month);
  return (
    <View style={styles.close}>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={() => {
          setBusy(true);
          void closeMonth(month).finally(() => setBusy(false));
        }}
        style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
      >
        <Text style={styles.closeText}>{busy ? 'Closing…' : `I'm done with ${name}`}</Text>
      </Pressable>
      <Text style={[styles.meta, styles.centre]}>Closes {name} now: the AI write-up is written tonight. A late entry still updates your carries and covers.</Text>
    </View>
  );
}

function causeFor(ai: AiReview, category: string): string | null {
  return ai.status === 'done' ? (ai.writeUp.causes.find((c) => c.category === category)?.text ?? null) : null;
}

function AiWriteUp({ ai }: { ai: AiReview }) {
  const colors = useColors();
  const styles = useStyles();
  const admin = useIsAdmin();
  if (ai.status === 'off') return null;
  return (
    <View style={styles.ai}>
      <View style={styles.aiLabel}>
        <Feather name="cpu" size={13} color={colors.muted} />
        <Text style={styles.aiLabelText}>AI write-up</Text>
      </View>
      {ai.status === 'done' && <Text style={styles.aiText}>{ai.writeUp.summary}</Text>}
      {ai.status === 'waiting' && <Text style={styles.meta}>Being written on {admin ? 'your' : "Deva's"} PC. It appears here once the PC is on; the numbers below are already final.</Text>}
      {ai.status === 'failed' && <Text style={styles.meta}>The AI couldn't write this month's review. The numbers below are complete.</Text>}
    </View>
  );
}

function Headline({ review }: { review: MonthReview }) {
  const colors = useColors();
  const styles = useStyles();
  const kept = review.income - review.spent;
  const status = review.budget === null ? 'ok' : review.inBudgets > review.budget ? 'over' : 'ok';
  return (
    <MoneyCard>
      <Text style={styles.heroMuted}>{review.budget === null ? 'You spent' : 'Spent in your budgets'}</Text>
      <View style={styles.big}>
        <Text style={[styles.bigAmount, status === 'over' && { color: colors.heroDanger }]}>{rupees(review.budget === null ? review.spent : review.inBudgets)}</Text>
        {review.budget !== null && <Text style={styles.heroMuted}>of {rupees(review.budget)}</Text>}
      </View>
      {review.budget !== null && <ProgressBar value={review.inBudgets / review.budget} status={status} onHero />}
      {review.budget !== null && (
        <Text style={styles.heroNote}>
          {review.inBudgets > review.budget
            ? `${rupees(review.inBudgets - review.budget)} over your total budget.`
            : `${rupees(review.budget - review.inBudgets)} under your total budget.`}
          {review.outside > 0 ? ` Another ${rupees(review.outside)} went outside your budgets.` : ''}
        </Text>
      )}
      <View style={styles.stats}>
        <Stat label="Money in" amount={review.income} />
        <Stat label="Spent" amount={review.spent} />
        <Stat label={kept >= 0 ? 'Kept' : 'Spent more than came in'} amount={Math.abs(kept) as Paise} tone={kept >= 0 ? 'good' : 'bad'} />
      </View>
    </MoneyCard>
  );
}

function Stat({ label, amount, tone }: { label: string; amount: Paise; tone?: 'good' | 'bad' }) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel} numberOfLines={2}>
        {label}
      </Text>
      <Text style={[styles.statAmount, tone === 'good' && { color: colors.heroAccent }, tone === 'bad' && { color: colors.heroDanger }]}>{rupees(amount)}</Text>
    </View>
  );
}

function OverspendCard({ overspend: o, month, cause }: { overspend: ReviewOverspend; month: MonthKey; cause: string | null }) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <View style={styles.card}>
      <Pressable accessibilityRole="button" onPress={() => router.push(budgetHref(o.categoryId, month))} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
        <CategoryIcon category={o.category} />
        <View style={styles.grow}>
          <Text style={styles.name} numberOfLines={1}>
            {o.category.name}
          </Text>
          <Text style={styles.meta}>
            {rupees(o.spent)} of {rupees(o.limit)}
            {o.average > 0 ? ` · usually ${rupees(o.average)}` : ''}
          </Text>
        </View>
        <Text style={styles.over}>{rupees(o.over)} over</Text>
      </Pressable>
      {cause && (
        <View style={styles.cause}>
          <Feather name="cpu" size={12} color={colors.muted} style={styles.causeIcon} />
          <Text style={styles.causeText}>{cause}</Text>
        </View>
      )}
      {o.payees.map((p) => (
        <View key={p.merchant} style={styles.line}>
          <Text style={styles.lineText} numberOfLines={1}>
            {p.merchant} · {p.count}×
          </Text>
          <Text style={styles.lineAmount}>{rupees(p.amount)}</Text>
        </View>
      ))}
      {o.largest.length > 0 && <Text style={styles.subhead}>Largest entries</Text>}
      {o.largest.map((item) => (
        <Pressable
          key={item.transactionId}
          accessibilityRole="button"
          onPress={() => router.push(`/transaction/${item.transactionId}`)}
          style={({ pressed }) => [styles.line, pressed && styles.pressed]}
        >
          <Text style={styles.lineText} numberOfLines={1}>
            {item.counterparty ?? 'Unknown'} · {formatDate(item.occurredAt)}
          </Text>
          <Text style={styles.lineAmount}>{rupees(item.amount)}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function reason(s: ReviewSuggestion): string {
  if (s.kind === 'raise') return 'Over budget in at least 2 of the last 3 months.';
  if (s.kind === 'lower') return `Under ${rupees(Math.round(s.current! * 0.75))} in each of the last 3 months.`;
  return 'No budget yet, and it is one of your larger categories.';
}

function SuggestionCard({ suggestion: s, onEdit, onIgnored }: { suggestion: ReviewSuggestion; onEdit: () => void; onIgnored: () => void }) {
  const styles = useStyles();
  const [busy, setBusy] = useState(false);
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <CategoryIcon category={s.category} />
        <View style={styles.grow}>
          <Text style={styles.name} numberOfLines={1}>
            {s.category.name}
          </Text>
          <Text style={styles.meta}>{reason(s)}</Text>
        </View>
        <Text style={styles.amount}>
          {s.current !== null && <Text style={styles.of}>{rupees(s.current)} → </Text>}
          {rupees(s.suggested)}
        </Text>
      </View>
      <View style={styles.choices}>
        <Choice
          label={busy ? 'Saving…' : s.current === null ? 'Set budget' : 'Accept'}
          primary
          onPress={async () => {
            setBusy(true);
            await acceptSuggestion(s.categoryId, s.suggested);
            await requestNotificationPermission();
          }}
        />
        <Choice label="Edit" onPress={onEdit} />
        <Choice label="Ignore" onPress={() => void ignoreSuggestion(s).then(onIgnored)} />
      </View>
    </View>
  );
}

/**
 * BUD-5 (decision 0034): for each category budgeted in both months, carry
 * last month's leftover into this month or take its overspend off, or leave
 * it. Asked per category, while the new month is open; "Carry all" answers
 * every open question at once.
 */
function CarrySection({ carries, month, onChanged }: { carries: CarryChoice[]; month: MonthKey; onChanged: () => void }) {
  const styles = useStyles();
  const [busy, setBusy] = useState(false);
  const open = carries.filter((c) => c.answer === null);
  const into = monthName(addMonths(month, 1));
  const run = async (work: Promise<void>) => {
    setBusy(true);
    try {
      await work;
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  return (
    <>
      <SectionTitle>Leftovers and overspends</SectionTitle>
      <Text style={styles.meta}>
        Carry what was left in {monthName(month)} into {into}'s budget, or take what went over off it. Until {into} ends, the amount follows {monthName(month)}'s numbers, so a late entry updates it. An overspend bigger than a month's budget keeps coming off the months after until it's cleared.
      </Text>
      {open.length > 1 && (
        <View style={styles.carryAll}>
          <Choice label={busy ? 'Saving…' : `Carry all ${open.length}`} primary onPress={() => !busy && void run(answerCarries(open))} />
        </View>
      )}
      {carries.map((c) => (
        <CarryCard
          key={c.category.id}
          choice={c}
          month={month}
          busy={busy}
          onAnswer={(leave, spread) => run(answerCarries([c], leave, spread))}
          onCover={() => c.cover && run(coverFromReview(c.cover))}
        />
      ))}
    </>
  );
}

function CarryCard(props: { choice: CarryChoice; month: MonthKey; busy: boolean; onAnswer: (leave: boolean, spread: number | null) => void; onCover: () => void }) {
  const { choice: c, month, busy, onAnswer } = props;
  const colors = useColors();
  const styles = useStyles();
  const [changing, setChanging] = useState(false);
  // How an overspend comes off: as needed unless the user picks a spread (decision 0034).
  const [spread, setSpread] = useState<number | null>(c.spread);
  const [picking, setPicking] = useState(false);
  const into = monthName(c.into);
  const left = c.amount > 0;
  const size = Math.abs(c.amount) as Paise;
  const asking = c.answer === null || changing;
  const answer = (leave: boolean) => {
    if (busy) return;
    setChanging(false);
    onAnswer(leave, spread);
  };
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <CategoryIcon category={c.category} />
        <View style={styles.grow}>
          <Text style={styles.name} numberOfLines={1}>
            {c.category.name}
          </Text>
          <Text style={styles.meta}>
            {rupees(size)} {left ? 'left' : 'over'} in {monthName(month)}
          </Text>
        </View>
        {!asking && (
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setChanging(true)}>
            <Text style={styles.link}>Change</Text>
          </Pressable>
        )}
      </View>
      {asking && c.cover && (
        <View style={styles.cover}>
          <Text style={styles.meta}>
            {coverNames(c.cover)} {c.cover.from.length === 1 ? 'has' : 'have'} money left in {monthName(month)}. Cover {c.cover.total < size ? `${rupees(c.cover.total)} of it` : 'it'} there first
            {c.cover.total < size ? `, then decide on the other ${rupees(paise(size - c.cover.total))}` : ''}?
          </Text>
          <View style={[styles.choices, styles.flush]}>
            <Choice label={`Cover ${rupees(c.cover.total)} from ${coverNames(c.cover)}`} onPress={() => !busy && props.onCover()} />
          </View>
        </View>
      )}
      {asking ? (
        <View style={styles.choices}>
          <Choice
            label={left ? `Carry ${rupees(size)} into ${into}` : spread === null ? `Take ${rupees(size)} off ${into}` : `Take ${rupees(size)} off over ${spread} months`}
            primary
            onPress={() => answer(false)}
          />
          <Choice label="Leave it" onPress={() => answer(true)} />
          {!left && (
            <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setPicking(true)} style={styles.how}>
              <Text style={styles.link}>How?</Text>
            </Pressable>
          )}
        </View>
      ) : (
        <View style={styles.answer}>
          <Feather name="check" size={14} color={colors.primary} />
          <Text style={styles.answerText}>
            {c.answer === 0
              ? `Left as it was. ${into} keeps its usual budget.`
              : c.answer! > 0
                ? `${rupees(c.answer!)} carried into ${into}.`
                : `${rupees(-c.answer! as Paise)} taken off from ${into}, ${spreadText(c.spread)}.`}
          </Text>
        </View>
      )}
      {!left && (
        <SpreadSheet
          visible={picking}
          amount={size}
          value={spread}
          onPick={(next) => {
            setSpread(next);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </View>
  );
}

function Choice({ label, primary, onPress }: { label: string; primary?: boolean; onPress: () => void }) {
  const styles = useStyles();
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.choice, primary && styles.choicePrimary, pressed && styles.pressed]}>
      <Text style={[styles.choiceText, primary && styles.choiceTextPrimary]}>{label}</Text>
    </Pressable>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { paddingHorizontal: 20, paddingBottom: 48, gap: 10 },
  months: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.3 },
  month: { fontSize: 16, fontWeight: '600', color: colors.text, minWidth: 140, textAlign: 'center' },
  heroMuted: { fontSize: 13, color: colors.heroMuted },
  heroNote: { fontSize: 14, color: colors.heroText, lineHeight: 20 },
  big: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  bigAmount: { fontSize: 32, fontWeight: '700', color: colors.heroText, letterSpacing: -1, fontVariant: ['tabular-nums'] },
  stats: { flexDirection: 'row', gap: 10, marginTop: 4 },
  stat: { flex: 1, minWidth: 0, gap: 2 },
  statLabel: { fontSize: 12, color: colors.heroMuted },
  statAmount: { fontSize: 16, fontWeight: '700', color: colors.heroText, fontVariant: ['tabular-nums'] },
  card: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: 16, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, gap: 8 },
  pressed: { opacity: 0.85 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  grow: { flex: 1, minWidth: 0 },
  name: { fontSize: 15, fontWeight: '600', color: colors.text },
  amount: { fontSize: 14, fontWeight: '600', color: colors.text, fontVariant: ['tabular-nums'] },
  of: { color: colors.muted, fontWeight: '400' },
  over: { fontSize: 14, fontWeight: '700', color: colors.warning, fontVariant: ['tabular-nums'] },
  line: { flexDirection: 'row', justifyContent: 'space-between', gap: 8, paddingLeft: 46, minHeight: 28, alignItems: 'center' },
  lineText: { fontSize: 13, color: colors.secondary, flex: 1 },
  lineAmount: { fontSize: 13, color: colors.secondary, fontVariant: ['tabular-nums'] },
  subhead: { fontSize: 12, fontWeight: '600', color: colors.muted, paddingLeft: 46, marginTop: 2 },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingLeft: 46 },
  carryAll: { flexDirection: 'row' },
  cover: { gap: 8, paddingLeft: 46 },
  flush: { paddingLeft: 0 },
  how: { minHeight: 36, justifyContent: 'center', paddingHorizontal: 4 },
  answer: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 46 },
  answerText: { fontSize: 13, color: colors.secondary, flex: 1 },
  link: { fontSize: 13, fontWeight: '600', color: colors.primary },
  choice: { minHeight: 36, paddingHorizontal: 14, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  choicePrimary: { backgroundColor: colors.ink, borderColor: colors.ink },
  choiceText: { fontSize: 13, fontWeight: '600', color: colors.text },
  choiceTextPrimary: { color: colors.onInk },
  meta: { fontSize: 13, color: colors.muted, lineHeight: 19 },
  centre: { textAlign: 'center' },
  bold: { fontWeight: '700' },
  note: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 12, gap: 10 },
  noteOpen: { backgroundColor: colors.warningSurface },
  noteOpenText: { fontSize: 13, color: colors.warning, lineHeight: 19 },
  noteClosed: { backgroundColor: colors.primarySurface },
  noteClosedText: { fontSize: 13, color: colors.text, lineHeight: 19 },
  aiWaiting: { padding: 14, borderRadius: 16, borderWidth: 1, borderStyle: 'dashed', borderColor: colors.border },
  close: { gap: 8, marginTop: 12 },
  closeButton: { minHeight: 50, borderRadius: 14, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  closeText: { fontSize: 15, fontWeight: '700', color: colors.onInk },
  ai: { padding: 14, borderRadius: 16, borderWidth: 1, borderColor: colors.border, gap: 6 },
  aiLabel: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  aiLabelText: { fontSize: 12, fontWeight: '600', color: colors.muted },
  aiText: { fontSize: 14, color: colors.text, lineHeight: 21 },
  cause: { flexDirection: 'row', gap: 6, paddingLeft: 46 },
  causeIcon: { marginTop: 3 },
  causeText: { fontSize: 13, color: colors.secondary, lineHeight: 19, flex: 1, fontStyle: 'italic' },
}));
