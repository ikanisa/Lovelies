"""Public entry points for single-request decisions and bounded page ranking."""

from __future__ import annotations

import numpy as np

from pictured_ml_face.matching_core import (
    EMBEDDING_DIMENSIONS,
    MAX_MATCH_CANDIDATES,
    CosineVectorMatcher,
    ThresholdDecisionEngine,
    _bounded_number,
    _snapshot_request,
    match_candidates,
    normalize,
    rank_face_candidates,
)
from pictured_ml_face.models import CandidateEmbedding, MatchDecision, MatchRequest, MatchResult

__all__ = [
    "CandidateEmbedding", "CosineVectorMatcher", "EMBEDDING_DIMENSIONS", "MAX_MATCH_CANDIDATES",
    "MatchDecision", "MatchRequest", "MatchResult", "ThresholdDecisionEngine", "match_candidates",
    "normalize", "rank_candidate_distances", "rank_face_candidates",
]


def rank_candidate_distances(
    request: MatchRequest,
    *,
    matcher: CosineVectorMatcher | None = None,
) -> list[tuple[float, CandidateEmbedding]]:
    """Return a bounded page's two nearest distinct identities, without deciding.

    The complete-set consumer must merge the top two from every sealed page
    before applying the distance/margin policy. Discarding page-local losers
    after an acceptance decision would miss a runner-up in another page.
    """
    request = _snapshot_request(request)
    owners: dict[str, str] = {}
    for candidate in request.candidates:
        owner = owners.setdefault(candidate.face_profile_id, candidate.user_id)
        if owner != candidate.user_id:
            raise ValueError("Conflicting candidate profile identity")
    matcher = matcher if matcher is not None else CosineVectorMatcher()
    query = normalize(np.array(request.embedding, dtype=np.float32))
    best_per_user: dict[str, tuple[float, CandidateEmbedding]] = {}
    for candidate in request.candidates:
        candidate_vector = normalize(np.array(candidate.embedding, dtype=np.float32))
        distance = _bounded_number(matcher.distance(query, candidate_vector), 2.0, "match distance")
        previous = best_per_user.get(candidate.user_id)
        if previous is None or (distance, candidate.face_profile_id) < (
            previous[0],
            previous[1].face_profile_id,
        ):
            best_per_user[candidate.user_id] = (distance, candidate)
    return sorted(
        best_per_user.values(), key=lambda item: (item[0], item[1].user_id, item[1].face_profile_id)
    )[:2]
