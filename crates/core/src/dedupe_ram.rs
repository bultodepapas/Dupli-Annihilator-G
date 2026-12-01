use ahash::RandomState;
use hashbrown::HashSet;
use indexmap::IndexSet;

#[derive(Debug)]
pub enum RamStore {
    Stable(IndexSet<Box<str>, RandomState>),
    Unordered(HashSet<Box<str>, RandomState>),
}

impl RamStore {
    pub fn new_stable() -> Self {
        Self::Stable(IndexSet::with_hasher(RandomState::new()))
    }

    pub fn new_unordered() -> Self {
        Self::Unordered(HashSet::with_hasher(RandomState::new()))
    }

    pub fn reserve(&mut self, n: usize) {
        match self {
            Self::Stable(set) => set.reserve(n),
            Self::Unordered(set) => set.reserve(n),
        }
    }

    pub fn insert(&mut self, token: &str) -> bool {
        match self {
            Self::Stable(set) => !set.contains(token) && set.insert(token.into()),
            Self::Unordered(set) => {
                let mut inserted = false;
                set.get_or_insert_with(token, |token| {
                    inserted = true;
                    token.into()
                });
                inserted
            }
        }
    }

    /// Allocate eagerly when most inserts have been misses. Stable storage has
    /// no borrowed entry API, so this saves a second lookup on new tokens.
    #[inline]
    pub(crate) fn insert_counted(&mut self, token: &str, unique: u64, duplicates: u64) -> bool {
        match self {
            Self::Stable(set) if unique > duplicates.saturating_mul(3) => set.insert(token.into()),
            _ => self.insert(token),
        }
    }

    pub fn into_tokens(self) -> Vec<Box<str>> {
        match self {
            Self::Stable(set) => set.into_iter().collect(),
            Self::Unordered(set) => set.into_iter().collect(),
        }
    }

    pub(crate) fn try_for_each(
        self,
        mut visit: impl FnMut(&str) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        match self {
            Self::Stable(set) => set.into_iter().try_for_each(|token| visit(&token)),
            Self::Unordered(set) => set.into_iter().try_for_each(|token| visit(&token)),
        }
    }
}
