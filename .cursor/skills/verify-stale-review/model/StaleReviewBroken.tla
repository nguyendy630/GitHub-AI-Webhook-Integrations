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
    pushed

vars == <<head, pc, seen, comment, postedHead, pushed>>

Pcs == {"idle", "fetched", "reviewed", "checked", "posted", "skipped"}

Init ==
    /\ head = 1
    /\ pc = [w \in Workers |-> "idle"]
    /\ seen = [w \in Workers |-> 0]
    /\ comment = 0
    /\ postedHead = [w \in Workers |-> 0]
    /\ pushed = FALSE

PushHead ==
    /\ pushed = FALSE
    /\ head = 1
    /\ head' = 2
    /\ pushed' = TRUE
    /\ UNCHANGED <<pc, seen, comment, postedHead>>

FetchHead(w) ==
    /\ pc[w] = "idle"
    /\ pc' = [pc EXCEPT ![w] = "fetched"]
    /\ seen' = [seen EXCEPT ![w] = head]
    /\ UNCHANGED <<head, comment, postedHead, pushed>>

FinishReview(w) ==
    /\ pc[w] = "fetched"
    /\ pc' = [pc EXCEPT ![w] = "reviewed"]
    /\ UNCHANGED <<head, seen, comment, postedHead, pushed>>

RecheckHead(w) ==
    /\ pc[w] = "reviewed"
    /\ pc' = [pc EXCEPT ![w] = "checked"]
    /\ UNCHANGED <<head, seen, comment, postedHead, pushed>>

PostComment(w) ==
    /\ pc[w] = "checked"
    /\ comment' = seen[w]
    /\ postedHead' = [postedHead EXCEPT ![w] = head]
    /\ pc' = [pc EXCEPT ![w] = "posted"]
    /\ UNCHANGED <<head, seen, pushed>>

Done ==
    /\ \A w \in Workers: pc[w] \in {"posted", "skipped"}
    /\ UNCHANGED vars

Next ==
    \/ PushHead
    \/ \E w \in Workers:
         FetchHead(w) \/ FinishReview(w) \/ RecheckHead(w) \/ PostComment(w)
    \/ Done

Spec == Init /\ [][Next]_vars

PostOnlyCurrentHead ==
    \A w \in Workers:
        pc[w] = "posted" => seen[w] = postedHead[w]

NoOlderOverwrite ==
    comment # 1 \/ \A w \in Workers: ~(pc[w] = "posted" /\ seen[w] = 2)

SkipWhenHeadMoved ==
    \A w \in Workers:
        (pc[w] = "skipped") => (seen[w] # 0)

TypeOK ==
    /\ head \in {1, 2}
    /\ comment \in {0, 1, 2}
    /\ pushed \in BOOLEAN
    /\ \A w \in Workers:
         /\ pc[w] \in Pcs
         /\ seen[w] \in {0, 1, 2}
         /\ postedHead[w] \in {0, 1, 2}

=============================================================================
