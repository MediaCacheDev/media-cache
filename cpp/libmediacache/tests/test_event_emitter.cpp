#include <gtest/gtest.h>
#include <functional>
#include <mediacache/event_emitter.h>
#include <atomic>
#include <set>
#include <thread>
#include <vector>

using namespace mediacache;

TEST(EventEmitter, SingleListenerReceivesEvent) {
    EventEmitter emitter;
    CacheEvent received{};
    bool called = false;

    emitter.on(EventType::CacheHit, [&](const CacheEvent& e) {
        called = true;
        received = e;
    });

    CacheEvent event{};
    event.type = EventType::CacheHit;
    event.cacheKey = "test-key";
    event.sizeBytes = 1024;
    emitter.emit(event);

    EXPECT_TRUE(called);
    EXPECT_EQ(received.cacheKey, "test-key");
    EXPECT_EQ(received.sizeBytes, 1024);
}

TEST(EventEmitter, MultipleListenersSameType) {
    EventEmitter emitter;
    int callCount = 0;

    emitter.on(EventType::DownloadStarted, [&](const CacheEvent&) { callCount++; });
    emitter.on(EventType::DownloadStarted, [&](const CacheEvent&) { callCount++; });
    emitter.on(EventType::DownloadStarted, [&](const CacheEvent&) { callCount++; });

    CacheEvent event{};
    event.type = EventType::DownloadStarted;
    emitter.emit(event);

    EXPECT_EQ(callCount, 3);
}

TEST(EventEmitter, OnlyMatchingTypeInvoked) {
    EventEmitter emitter;
    bool hitCalled = false;
    bool missCalled = false;

    emitter.on(EventType::CacheHit, [&](const CacheEvent&) { hitCalled = true; });
    emitter.on(EventType::CacheMiss, [&](const CacheEvent&) { missCalled = true; });

    CacheEvent event{};
    event.type = EventType::CacheHit;
    emitter.emit(event);

    EXPECT_TRUE(hitCalled);
    EXPECT_FALSE(missCalled);
}

TEST(EventEmitter, UnsubscribeRemovesSpecificListener) {
    EventEmitter emitter;
    int countA = 0;
    int countB = 0;

    auto unsubA = emitter.on(EventType::CacheStored, [&](const CacheEvent&) { countA++; });
    emitter.on(EventType::CacheStored, [&](const CacheEvent&) { countB++; });

    CacheEvent event{};
    event.type = EventType::CacheStored;

    emitter.emit(event);
    EXPECT_EQ(countA, 1);
    EXPECT_EQ(countB, 1);

    unsubA();
    emitter.emit(event);
    EXPECT_EQ(countA, 1);
    EXPECT_EQ(countB, 2);
}

TEST(EventEmitter, RemoveAllListenersForType) {
    EventEmitter emitter;
    int hitCount = 0;
    int missCount = 0;

    emitter.on(EventType::CacheHit, [&](const CacheEvent&) { hitCount++; });
    emitter.on(EventType::CacheHit, [&](const CacheEvent&) { hitCount++; });
    emitter.on(EventType::CacheMiss, [&](const CacheEvent&) { missCount++; });

    emitter.removeAllListeners(EventType::CacheHit);

    CacheEvent hitEvent{};
    hitEvent.type = EventType::CacheHit;
    emitter.emit(hitEvent);

    CacheEvent missEvent{};
    missEvent.type = EventType::CacheMiss;
    emitter.emit(missEvent);

    EXPECT_EQ(hitCount, 0);
    EXPECT_EQ(missCount, 1);
}

TEST(EventEmitter, RemoveAllListenersGlobal) {
    EventEmitter emitter;
    int count = 0;

    emitter.on(EventType::CacheHit, [&](const CacheEvent&) { count++; });
    emitter.on(EventType::CacheMiss, [&](const CacheEvent&) { count++; });
    emitter.on(EventType::Error, [&](const CacheEvent&) { count++; });

    emitter.removeAllListeners();

    CacheEvent e1{};
    e1.type = EventType::CacheHit;
    emitter.emit(e1);

    CacheEvent e2{};
    e2.type = EventType::CacheMiss;
    emitter.emit(e2);

    CacheEvent e3{};
    e3.type = EventType::Error;
    emitter.emit(e3);

    EXPECT_EQ(count, 0);
}

TEST(EventEmitter, ListenerCountReturnsCorrectCount) {
    EventEmitter emitter;

    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 0);

    auto unsub1 = emitter.on(EventType::DownloadProgress, [](const CacheEvent&) {});
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 1);

    auto unsub2 = emitter.on(EventType::DownloadProgress, [](const CacheEvent&) {});
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 2);

    emitter.on(EventType::CacheHit, [](const CacheEvent&) {});
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 2);
    EXPECT_EQ(emitter.listenerCount(EventType::CacheHit), 1);

    unsub1();
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 1);

    unsub2();
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress), 0);
}

TEST(EventEmitter, EmitWithNoListenersDoesNotCrash) {
    EventEmitter emitter;

    CacheEvent event{};
    event.type = EventType::DownloadFailed;
    event.reason = "timeout";

    EXPECT_NO_THROW(emitter.emit(event));
}

TEST(EventEmitter, ThreadSafetyConcurrentEmits) {
    EventEmitter emitter;
    std::atomic<int> callCount{0};

    for (int i = 0; i < 10; i++) {
        emitter.on(EventType::DownloadProgress, [&](const CacheEvent&) {
            callCount.fetch_add(1, std::memory_order_relaxed);
        });
    }

    constexpr int kThreads = 8;
    constexpr int kEmitsPerThread = 100;
    std::vector<std::thread> threads;

    for (int t = 0; t < kThreads; t++) {
        threads.emplace_back([&]() {
            for (int i = 0; i < kEmitsPerThread; i++) {
                CacheEvent event{};
                event.type = EventType::DownloadProgress;
                event.percent = static_cast<double>(i) / kEmitsPerThread;
                emitter.emit(event);
            }
        });
    }

    for (auto& th : threads) {
        th.join();
    }

    EXPECT_EQ(callCount.load(), kThreads * kEmitsPerThread * 10);
}

TEST(EventEmitter, NewEventTypes_CacheSyncOrphaned) {
    EventEmitter emitter;
    CacheEvent received{};
    bool called = false;

    emitter.on(EventType::CacheSyncOrphaned, [&](const CacheEvent& e) {
        called = true;
        received = e;
    });

    CacheEvent event{};
    event.type = EventType::CacheSyncOrphaned;
    event.cacheKey = "orphan-key";
    emitter.emit(event);

    EXPECT_TRUE(called);
    EXPECT_EQ(received.cacheKey, "orphan-key");
    EXPECT_EQ(received.type, EventType::CacheSyncOrphaned);
}

TEST(EventEmitter, NewEventTypes_CacheSyncCompleted) {
    EventEmitter emitter;
    CacheEvent received{};
    bool called = false;

    emitter.on(EventType::CacheSyncCompleted, [&](const CacheEvent& e) {
        called = true;
        received = e;
    });

    CacheEvent event{};
    event.type = EventType::CacheSyncCompleted;
    event.sizeBytes = 5;
    event.freedBytes = 3;
    emitter.emit(event);

    EXPECT_TRUE(called);
    EXPECT_EQ(received.sizeBytes, 5);
    EXPECT_EQ(received.freedBytes, 3);
    EXPECT_EQ(received.type, EventType::CacheSyncCompleted);
}

TEST(EventEmitter, AllEventTypesHaveDistinctValues) {
    std::set<int> values;
    values.insert(static_cast<int>(EventType::MediaRequested));
    values.insert(static_cast<int>(EventType::DownloadStarted));
    values.insert(static_cast<int>(EventType::DownloadProgress));
    values.insert(static_cast<int>(EventType::DownloadCompleted));
    values.insert(static_cast<int>(EventType::DownloadFailed));
    values.insert(static_cast<int>(EventType::DownloadCancelled));
    values.insert(static_cast<int>(EventType::CacheHit));
    values.insert(static_cast<int>(EventType::CacheMiss));
    values.insert(static_cast<int>(EventType::CacheStored));
    values.insert(static_cast<int>(EventType::CacheEvicted));
    values.insert(static_cast<int>(EventType::CacheExpired));
    values.insert(static_cast<int>(EventType::CacheInvalidated));
    values.insert(static_cast<int>(EventType::CacheCleared));
    values.insert(static_cast<int>(EventType::CacheSyncOrphaned));
    values.insert(static_cast<int>(EventType::CacheSyncCompleted));
    values.insert(static_cast<int>(EventType::Error));

    EXPECT_EQ(values.size(), 16u);
}

TEST(EventEmitter, EventTypeEnumValues) {
    EXPECT_EQ(static_cast<int>(EventType::MediaRequested), 0);
    EXPECT_EQ(static_cast<int>(EventType::DownloadStarted), 1);
    EXPECT_EQ(static_cast<int>(EventType::DownloadProgress), 2);
    EXPECT_EQ(static_cast<int>(EventType::DownloadCompleted), 3);
    EXPECT_EQ(static_cast<int>(EventType::DownloadFailed), 4);
    EXPECT_EQ(static_cast<int>(EventType::DownloadCancelled), 5);
    EXPECT_EQ(static_cast<int>(EventType::CacheHit), 6);
    EXPECT_EQ(static_cast<int>(EventType::CacheMiss), 7);
    EXPECT_EQ(static_cast<int>(EventType::CacheStored), 8);
    EXPECT_EQ(static_cast<int>(EventType::CacheEvicted), 9);
    EXPECT_EQ(static_cast<int>(EventType::CacheExpired), 10);
    EXPECT_EQ(static_cast<int>(EventType::CacheInvalidated), 11);
    EXPECT_EQ(static_cast<int>(EventType::CacheCleared), 12);
    EXPECT_EQ(static_cast<int>(EventType::CacheSyncOrphaned), 13);
    EXPECT_EQ(static_cast<int>(EventType::CacheSyncCompleted), 14);
    EXPECT_EQ(static_cast<int>(EventType::Error), 15);
}

TEST(EventEmitter, UnsubscribeDuringEmitDoesNotCrash) {
    EventEmitter emitter;
    std::function<void()> unsub;
    int callCount = 0;

    unsub = emitter.on(EventType::CacheEvicted, [&](const CacheEvent&) {
        callCount++;
        unsub();
    });

    emitter.on(EventType::CacheEvicted, [&](const CacheEvent&) {
        callCount++;
    });

    CacheEvent event{};
    event.type = EventType::CacheEvicted;

    EXPECT_NO_THROW(emitter.emit(event));
    EXPECT_EQ(callCount, 2);

    callCount = 0;
    emitter.emit(event);
    EXPECT_EQ(callCount, 1);
}

// ─── Per-key index ─────────────────────────────────────────────────────────

TEST(EventEmitter, OnForKey_OnlyDeliversForMatchingKey) {
    EventEmitter emitter;
    int aCount = 0;
    int bCount = 0;

    emitter.onForCacheKey(EventType::DownloadProgress, "a.mp4", [&](const CacheEvent&) { aCount++; });
    emitter.onForCacheKey(EventType::DownloadProgress, "b.mp4", [&](const CacheEvent&) { bCount++; });

    CacheEvent eventA{};
    eventA.type = EventType::DownloadProgress;
    eventA.cacheKey = "a.mp4";
    emitter.emit(eventA);

    CacheEvent eventB{};
    eventB.type = EventType::DownloadProgress;
    eventB.cacheKey = "b.mp4";
    emitter.emit(eventB);

    EXPECT_EQ(aCount, 1);
    EXPECT_EQ(bCount, 1);

    CacheEvent eventC{};
    eventC.type = EventType::DownloadProgress;
    eventC.cacheKey = "c.mp4";  // no listener → both stay unchanged
    emitter.emit(eventC);

    EXPECT_EQ(aCount, 1);
    EXPECT_EQ(bCount, 1);
}

TEST(EventEmitter, OnForKey_DeliversToBothTiers) {
    EventEmitter emitter;
    int allCount = 0;
    int justACount = 0;

    emitter.on(EventType::DownloadProgress, [&](const CacheEvent&) { allCount++; });
    emitter.onForCacheKey(EventType::DownloadProgress, "a.mp4", [&](const CacheEvent&) { justACount++; });

    CacheEvent ev{};
    ev.type = EventType::DownloadProgress;
    ev.cacheKey = "a.mp4";
    emitter.emit(ev);

    EXPECT_EQ(allCount, 1);
    EXPECT_EQ(justACount, 1);
}

TEST(EventEmitter, OnForKey_UnsubscribeTearsDownEmptyBuckets) {
    EventEmitter emitter;
    auto off = emitter.onForCacheKey(EventType::DownloadProgress, "a.mp4", [](const CacheEvent&) {});
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress, "a.mp4"), 1);
    off();
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadProgress, "a.mp4"), 0);
    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress));
}

// ─── hasListenersFor() ────────────────────────────────────────────────────

TEST(EventEmitter, HasListenersFor_FalseWhenEmpty) {
    EventEmitter emitter;
    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress));
    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress, "a.mp4"));
}

TEST(EventEmitter, HasListenersFor_CacheLevelAlwaysWins) {
    EventEmitter emitter;
    emitter.on(EventType::DownloadProgress, [](const CacheEvent&) {});
    EXPECT_TRUE(emitter.hasListenersFor(EventType::DownloadProgress));
    EXPECT_TRUE(emitter.hasListenersFor(EventType::DownloadProgress, "a.mp4"));
    EXPECT_TRUE(emitter.hasListenersFor(EventType::DownloadProgress, "anything"));
}

TEST(EventEmitter, HasListenersFor_PerKeyOnlyMatchingKey) {
    EventEmitter emitter;
    emitter.onForCacheKey(EventType::DownloadProgress, "a.mp4", [](const CacheEvent&) {});
    EXPECT_TRUE(emitter.hasListenersFor(EventType::DownloadProgress));
    EXPECT_TRUE(emitter.hasListenersFor(EventType::DownloadProgress, "a.mp4"));
    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress, "b.mp4"));
}

TEST(EventEmitter, RemoveAllListenersForType_ClearsBothTiers) {
    EventEmitter emitter;
    emitter.on(EventType::DownloadProgress, [](const CacheEvent&) {});
    emitter.onForCacheKey(EventType::DownloadProgress, "a.mp4", [](const CacheEvent&) {});

    emitter.removeAllListeners(EventType::DownloadProgress);

    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress));
    EXPECT_FALSE(emitter.hasListenersFor(EventType::DownloadProgress, "a.mp4"));
}
