-------------------------- MODULE StaleReviewBroken --------------------------
(* Same as StaleReview except RecheckHead always proceeds to checked.
   This is the model of processReview after the headSha comparison is removed.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Workers

VARIABLES
    head,
    pc,
    seen,
    comment,
    postedHead,
    recheckedHead,
    pushed,
    lock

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
    /\ pc' = [pc EXCEPT ![w] = "fetched"]
    /\ seen' = [seen EXCEPT ![w] = head]
    /\ lock' = w
    /\ UNCHANGED <<head, comment, postedHead, recheckedHead, pushed>>

FinishReview(w) ==
    /\ pc[w] = "fetched"
    /\ pc' = [pc EXCEPT ![w] = "reviewed"]
    /\ UNCHANGED <<head, seen, comment, postedHead, recheckedHead, pushed, lock>>

RecheckHead(w) ==
    /\ pc[w] = "reviewed"
    /\ recheckedHead' = [recheckedHead EXCEPT ![w] = head]
    /\ pc' = [pc EXCEPT ![w] = "checked"]
    /\ UNCHANGED <<head, seen, comment, postedHead, pushed, lock>>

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

PostOnlyCurrentHead ==
    \A w \in Workers:
        pc[w] = "posted" => seen[w] = postedHead[w]

NoOlderOverwrite ==
    comment # 1 \/ \A w \in Workers: ~(pc[w] = "posted" /\ seen[w] = 2)

SkipWhenHeadMoved ==
    \A w \in Workers:
        (pc[w] = "skipped") =>
            /\ recheckedHead[w] # 0
            /\ recheckedHead[w] # seen[w]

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
