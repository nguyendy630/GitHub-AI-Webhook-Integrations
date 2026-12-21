---------------------------- MODULE StaleReview ----------------------------
(* Models processReview in src/queue/reviewWorker.js.
   Two workers match Worker concurrency: 2.
   A pull request head starts at sha1 and may move once to sha2.
   Each worker:
     FetchHead  -> getPullRequest, remember reviewedHeadSha
     FinishReview -> getPRFiles / review / format
     RecheckHead -> getPullRequest again; skip if head moved
     PostComment -> postPRComment
   PushHead may happen between any of those steps.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Workers

VARIABLES
    head,          \* 1 = sha1, 2 = sha2
    pc,            \* worker program counter
    seen,          \* reviewedHeadSha remembered at FetchHead
    comment,       \* 0 = no comment, else sha rank last posted
    postedHead,    \* head value at the moment that worker posted
    pushed         \* TRUE after the one allowed PushHead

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
    /\ IF head = seen[w]
         THEN pc' = [pc EXCEPT ![w] = "checked"]
         ELSE pc' = [pc EXCEPT ![w] = "skipped"]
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

(* A worker that posts must still be looking at the current PR head. *)
PostOnlyCurrentHead ==
    \A w \in Workers:
        pc[w] = "posted" => seen[w] = postedHead[w]

(* After sha2 has been posted, sha1 must not replace it. *)
NoOlderOverwrite ==
    comment # 1 \/ \A w \in Workers: ~(pc[w] = "posted" /\ seen[w] = 2)

(* If RecheckHead saw a moved head, that worker must skip. *)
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
