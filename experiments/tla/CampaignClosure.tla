--------------------------- MODULE CampaignClosure ---------------------------
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Operators, N, CheckRevision
ASSUME /\ Operators # {} /\ N \in Nat /\ N > 0 /\ CheckRevision \in BOOLEAN

VARIABLES journal, local, linked, frozenAt
vars == <<journal, local, linked, frozenAt>>

Kinds == {"open", "link", "close", "stop"}
Stages == {"idle", "proposed", "confirmed", "staged"}
Empty == [stage |-> "idle", kind |-> "none", revision |-> 0]

RECURSIVE Trace(_)
Trace(h) ==
    IF Len(h) = 0 THEN [phase |-> "ready", closed |-> 0]
    ELSE LET prior == Trace(SubSeq(h, 1, Len(h) - 1))
             kind == h[Len(h)].kind
         IN CASE kind = "open"  -> [prior EXCEPT !.phase = "open"]
              [] kind = "link"  -> [prior EXCEPT !.phase = "linked"]
              [] kind = "close" -> [prior EXCEPT !.phase = "ready", !.closed = @ + 1]
              [] OTHER          -> [prior EXCEPT !.phase = "stopped"]

Allowed(h, kind) ==
    LET state == Trace(h) IN
      /\ state.phase # "stopped" /\ state.closed < N
      /\ CASE kind = "open"  -> state.phase = "ready"
           [] kind = "link"  -> state.phase = "open"
           [] kind = "close" -> state.phase = "linked"
           [] kind = "stop"  -> TRUE

Init ==
    /\ journal = <<>> /\ local = [p \in Operators |-> Empty]
    /\ linked = {} /\ frozenAt = -1

Propose(p, kind) ==
    /\ linked = {} /\ frozenAt = -1
    /\ local[p] = Empty /\ Allowed(journal, kind)
    /\ local' = [local EXCEPT ![p] = [stage |-> "proposed", kind |-> kind, revision |-> Len(journal)]]
    /\ UNCHANGED <<journal, linked, frozenAt>>

Advance(p, before, after) ==
    /\ local[p].stage = before
    /\ local' = [local EXCEPT ![p].stage = after]
    /\ UNCHANGED <<journal, linked, frozenAt>>

Publish(p) ==
    /\ linked = {} /\ frozenAt = -1
    /\ local[p].stage = "staged"
    /\ ~CheckRevision \/ local[p].revision = Len(journal)
    /\ journal' = Append(journal, [kind |-> local[p].kind, revision |-> local[p].revision, by |-> p])
    /\ linked' = {p}
    /\ local' = [local EXCEPT ![p] = Empty]
    /\ UNCHANGED frozenAt

RemoveStagingLink(p) ==
    /\ linked = {p} /\ frozenAt = -1
    /\ linked' = {}
    /\ UNCHANGED <<journal, local, frozenAt>>

Discard(p) ==
    /\ local[p] # Empty
    /\ local' = [local EXCEPT ![p] = Empty]
    /\ UNCHANGED <<journal, linked, frozenAt>>

CrashAfterPublish(p) ==
    /\ linked = {p} /\ frozenAt = -1
    /\ frozenAt' = Len(journal)
    /\ UNCHANGED <<journal, local, linked>>

Next == \E p \in Operators:
    \/ \E kind \in Kinds: Propose(p, kind)
    \/ Advance(p, "proposed", "confirmed")
    \/ Advance(p, "confirmed", "staged")
    \/ Publish(p) \/ RemoveStagingLink(p) \/ Discard(p) \/ CrashAfterPublish(p)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ journal \in Seq([kind: Kinds, revision: Nat, by: Operators])
    /\ local \in [Operators -> [stage: Stages, kind: Kinds \cup {"none"}, revision: Nat]]
    /\ linked \subseteq Operators /\ Cardinality(linked) <= 1
    /\ frozenAt \in {-1} \cup 0..Len(journal)

RevisionBound == \A i \in 1..Len(journal): journal[i].revision = i - 1
LegalSequence == \A i \in 1..Len(journal): Allowed(SubSeq(journal, 1, i - 1), journal[i].kind)
WithinLimit == Trace(journal).closed <= N
NoReplayAfterUncertainWrite == frozenAt = -1 \/ (Len(journal) = frozenAt /\ linked # {})
=============================================================================
