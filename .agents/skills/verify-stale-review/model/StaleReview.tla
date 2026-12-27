---------------------------- MODULE StaleReview ----------------------------
(* Models processReview in src/queue/reviewWorker.js.
   Two workers match Worker concurrency: 2.
   A pull request head starts at sha1 and may move once to sha2.
   Each worker:
     FetchHead  -> getPullRequest, remember reviewedHeadSha
     FinishReview -> getPRFiles / review / format
     RecheckHead -> getPullRequest again; skip if head moved
     CreateInlineReview -> ensureInlineReview; does nothing without inline comments
     PostComment -> postPRComment
   PushHead may happen between any of those steps.
   withPrReviewLock lets only one worker run a given PR at a time.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Workers

VARIABLES
    head,          \* 1 = sha1, 2 = sha2
    pc,            \* worker program counter
    seen,          \* reviewedHeadSha remembered at FetchHead
    comment,       \* 0 = no comment, else sha rank last posted
    postedHead,    \* head value at the moment that worker posted
    recheckedHead, \* head observed by RecheckHead
    pushed,        \* TRUE after the one allowed PushHead
    lock           \* 0 when free, else the worker holding withPrReviewLock

vars == <<head, pc, seen, comment, postedHead, recheckedHead, pushed, lock>>

Pcs == {"idle", "fetched", "reviewed", "checked", "inlined", "posted", "skipped"}

Init ==
    /\ head = 1
    /\ pc = [w \in Workers |-> "idle"]
    /\ seen = [w \in Workers |-> 0]
    /\ comment = 0
    /\ postedHead = [w \in Workers |-> 0]
    /\ recheckedHead = [w \in Workers |-> 0]
    /\ pushed = FALSE
    /\ lock = 0

PushHead ==
    /\ pushed = FALSE
    /\ head = 1
    /\ head' = 2
    /\ pushed' = TRUE
    /\ UNCHANGED <<pc, seen, comment, postedHead, recheckedHead, lock>>

FetchHead(w) ==
    /\ pc[w] = "idle"
    /\ lock = 0
    /\ lock' = w
    /\ pc' = [pc EXCEPT ![w] = "fetched"]
    /\ seen' = [seen EXCEPT ![w] = head]
    /\ UNCHANGED <<head, comment, postedHead, recheckedHead, pushed>>

FinishReview(w) ==
    /\ pc[w] = "fetched"
    /\ pc' = [pc EXCEPT ![w] = "reviewed"]
    /\ UNCHANGED <<head, seen, comment, postedHead, recheckedHead, pushed, lock>>

RecheckHead(w) ==
    /\ pc[w] = "reviewed"
    /\ recheckedHead' = [recheckedHead EXCEPT ![w] = head]
    /\ IF head = seen[w]
         THEN /\ pc' = [pc EXCEPT ![w] = "checked"]
              /\ UNCHANGED lock
         ELSE /\ pc' = [pc EXCEPT ![w] = "skipped"]
              /\ lock' = 0
    /\ UNCHANGED <<head, seen, comment, postedHead, pushed>>

CreateInlineReview(w) ==
    /\ pc[w] = "checked"
    /\ pc' = [pc EXCEPT ![w] = "inlined"]
    /\ UNCHANGED <<head, seen, comment, postedHead, recheckedHead, pushed, lock>>

PostComment(w) ==
    /\ pc[w] = "inlined"
    /\ comment' = seen[w]
    /\ postedHead' = [postedHead EXCEPT ![w] = head]
    /\ pc' = [pc EXCEPT ![w] = "posted"]
    /\ lock' = 0
    /\ UNCHANGED <<head, seen, recheckedHead, pushed>>

Done ==
    /\ \A w \in Workers: pc[w] \in {"posted", "skipped"}
    /\ UNCHANGED vars

Next ==
    \/ PushHead
    \/ \E w \in Workers:
         FetchHead(w) \/ FinishReview(w) \/ RecheckHead(w)
           \/ CreateInlineReview(w) \/ PostComment(w)
    \/ Done

Spec == Init /\ [][Next]_vars

(* A worker that posts must still be looking at the current PR head. *)
PostOnlyCurrentHead ==
    \A w \in Workers:
        pc[w] = "posted" => seen[w] = postedHead[w]

(* After sha2 has been posted, sha1 must not replace it. *)
NoOlderOverwrite ==
    comment # 1 \/ \A w \in Workers: ~(pc[w] = "posted" /\ seen[w] = 2)

(* A skip happens only after RecheckHead observed a head different from seen. *)
SkipWhenHeadMoved ==
    \A w \in Workers:
        (pc[w] = "skipped") =>
            /\ recheckedHead[w] # 0
            /\ recheckedHead[w] # seen[w]

(* A worker may pass the recheck only when the observed head still matches. *)
CheckedOnlyWhenHeadMatched ==
    \A w \in Workers:
        (pc[w] \in {"checked", "posted"}) => (recheckedHead[w] = seen[w])

TypeOK ==
    /\ head \in {1, 2}
    /\ comment \in {0, 1, 2}
    /\ pushed \in BOOLEAN
    /\ lock \in (Workers \cup {0})
    /\ \A w \in Workers:
         /\ pc[w] \in Pcs
         /\ seen[w] \in {0, 1, 2}
         /\ postedHead[w] \in {0, 1, 2}
         /\ recheckedHead[w] \in {0, 1, 2}

=============================================================================
